//go:build js && wasm

package main

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/netip"
	"strings"
	"sync"
	"syscall/js"
	"time"

	"github.com/tailscale/tailcat"
	"golang.org/x/net/dns/dnsmessage"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
)

var defaultDNSServers = []netip.AddrPort{
	netip.MustParseAddrPort("1.1.1.1:53"),
	netip.MustParseAddrPort("8.8.8.8:53"),
}

func main() {
	js.Global().Set("tailcatNetConnect", js.FuncOf(tailcatNetConnect))
	if cb := js.Global().Get("onTailcatNetReady"); cb.Type() == js.TypeFunction {
		cb.Invoke()
	}
	select {}
}

// tailcatNetConnect establishes a persistent WireGuard tunnel to a
// `tailcat serve exit-node` peer and returns a JS session object:
//
//	{
//	  lookup(name: string): Promise<{ ips: string[] } | { error: string, code?: string }>,
//	  dial(host: string, port: number): Promise<JSConn>,
//	  close(): void,
//	}
func tailcatNetConnect(this js.Value, args []js.Value) any {
	if len(args) != 1 || args[0].Type() != js.TypeObject {
		return rejectedPromise(errors.New("tailcatNetConnect requires an options object"))
	}
	opts := args[0]
	addr := optString(opts, "addr")
	derpMapURL := optString(opts, "derpMapURL")
	dnsOpt := optString(opts, "dnsServer")
	logf := optLogf(opts)

	return makePromise(func() (any, error) {
		if addr == "" {
			return nil, errors.New("tailcat address (tc...) is required")
		}
		dnsServers := defaultDNSServers
		if dnsOpt != "" {
			if !strings.Contains(dnsOpt, ":") {
				dnsOpt += ":53"
			}
			ap, err := netip.ParseAddrPort(dnsOpt)
			if err != nil {
				return nil, fmt.Errorf("invalid dnsServer %q: %w", dnsOpt, err)
			}
			dnsServers = []netip.AddrPort{ap}
		}

		cl := &tailcat.Client{
			Server:     tailcat.Addr(addr),
			Key:        key.NewNode(),
			Logf:       logf,
			DERPMapURL: derpMapURL,
		}

		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		defer cancel()
		if err := pingUntil(ctx, cl); err != nil {
			cl.Close()
			return nil, fmt.Errorf("tailcat handshake failed: %w", err)
		}

		s := &netSession{
			cl:         cl,
			dnsServers: dnsServers,
		}
		return s.jsObject(), nil
	})
}

type netSession struct {
	cl         *tailcat.Client
	dnsServers []netip.AddrPort

	mu     sync.Mutex
	closed bool
	funcs  []js.Func
}

func (s *netSession) jsObject() js.Value {
	lookupFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		if len(args) != 1 || args[0].Type() != js.TypeString {
			return rejectedPromise(errors.New("lookup requires a hostname string"))
		}
		name := args[0].String()
		return makePromise(func() (any, error) {
			ips, nxdomain, err := s.lookupIPv4(name)
			if err != nil {
				if nxdomain {
					return map[string]any{"code": "ENOTFOUND", "error": err.Error()}, nil
				}
				return nil, err
			}
			arr := js.Global().Get("Array").New(len(ips))
			for i, ip := range ips {
				arr.SetIndex(i, ip)
			}
			return map[string]any{"ips": arr}, nil
		})
	})

	dialFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		if len(args) != 2 || args[0].Type() != js.TypeString || args[1].Type() != js.TypeNumber {
			return rejectedPromise(errors.New("dial requires (host: string, port: number)"))
		}
		host := args[0].String()
		port := uint16(args[1].Int())
		return makePromise(func() (any, error) {
			return s.dialTCP(host, port)
		})
	})

	closeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		s.close()
		return nil
	})

	s.mu.Lock()
	s.funcs = []js.Func{lookupFn, dialFn, closeFn}
	s.mu.Unlock()

	return js.ValueOf(map[string]any{
		"lookup": lookupFn,
		"dial":   dialFn,
		"close":  closeFn,
	})
}

func (s *netSession) close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	funcs := s.funcs
	s.funcs = nil
	s.mu.Unlock()

	s.cl.Close()
	for _, fn := range funcs {
		fn.Release()
	}
}

func (s *netSession) dialTCP(host string, port uint16) (js.Value, error) {
	ip, err := netip.ParseAddr(host)
	if err != nil {
		ips, _, lerr := s.lookupIPv4(host)
		if lerr != nil {
			return js.Undefined(), fmt.Errorf("resolve %q: %w", host, lerr)
		}
		if len(ips) == 0 {
			return js.Undefined(), fmt.Errorf("no IPv4 addresses for %q", host)
		}
		ip, err = netip.ParseAddr(ips[0])
		if err != nil {
			return js.Undefined(), err
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	conn, err := s.cl.DialTCP(ctx, netip.AddrPortFrom(ip.Unmap(), port))
	if err != nil {
		return js.Undefined(), err
	}
	return makeJSConn(conn), nil
}

func (s *netSession) lookupIPv4(name string) (ips []string, nxdomain bool, err error) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return nil, true, errors.New("empty hostname")
	}
	if addr, perr := netip.ParseAddr(trimmed); perr == nil && addr.Is4() {
		return []string{addr.String()}, false, nil
	}

	fqdn := trimmed
	if !strings.HasSuffix(fqdn, ".") {
		fqdn += "."
	}
	qname, err := dnsmessage.NewName(fqdn)
	if err != nil {
		return nil, true, fmt.Errorf("invalid DNS name %q: %w", name, err)
	}

	var idBuf [2]byte
	_, _ = rand.Read(idBuf[:])
	txID := binary.BigEndian.Uint16(idBuf[:])

	msg := dnsmessage.Message{
		Header: dnsmessage.Header{
			ID:               txID,
			RecursionDesired: true,
		},
		Questions: []dnsmessage.Question{
			{
				Name:  qname,
				Type:  dnsmessage.TypeA,
				Class: dnsmessage.ClassINET,
			},
		},
	}
	pkt, err := msg.Pack()
	if err != nil {
		return nil, false, err
	}

	var lastErr error
	for _, srv := range s.dnsServers {
		ips, nx, qerr := s.queryDNSOnce(srv, txID, pkt)
		if qerr == nil {
			return ips, false, nil
		}
		if nx {
			return nil, true, qerr
		}
		lastErr = qerr
	}
	if lastErr == nil {
		lastErr = errors.New("no DNS servers configured")
	}
	return nil, false, lastErr
}

func (s *netSession) queryDNSOnce(server netip.AddrPort, txID uint16, query []byte) (ips []string, nxdomain bool, err error) {
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()

	pc, err := s.cl.DialUDP(ctx, server)
	if err != nil {
		return nil, false, fmt.Errorf("dial UDP %v: %w", server, err)
	}
	defer pc.Close()

	_ = pc.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := pc.Write(query); err != nil {
		return nil, false, err
	}

	respBuf := make([]byte, tailcat.MaxUDPPayload)
	n, err := pc.Read(respBuf)
	if err != nil {
		return nil, false, err
	}

	var p dnsmessage.Parser
	hdr, err := p.Start(respBuf[:n])
	if err != nil {
		return nil, false, err
	}
	if hdr.ID != txID {
		return nil, false, errors.New("mismatched DNS transaction ID")
	}
	if hdr.RCode == dnsmessage.RCodeNameError {
		return nil, true, errors.New("NXDOMAIN")
	}
	if hdr.RCode != dnsmessage.RCodeSuccess {
		return nil, false, fmt.Errorf("DNS rcode %v", hdr.RCode)
	}
	if err := p.SkipAllQuestions(); err != nil {
		return nil, false, err
	}
	for {
		ah, err := p.AnswerHeader()
		if errors.Is(err, dnsmessage.ErrSectionDone) {
			break
		}
		if err != nil {
			return nil, false, err
		}
		if ah.Type == dnsmessage.TypeA {
			r, err := p.AResource()
			if err != nil {
				return nil, false, err
			}
			ips = append(ips, netip.AddrFrom4(r.A).String())
		} else {
			if err := p.SkipAnswer(); err != nil {
				return nil, false, err
			}
		}
	}
	return ips, false, nil
}

func pingUntil(ctx context.Context, cl *tailcat.Client) error {
	for {
		pctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		_, err := cl.Ping(pctx)
		cancel()
		if err == nil {
			return nil
		}
		if ctx.Err() != nil {
			return err
		}
	}
}

func makeJSConn(c net.Conn) js.Value {
	buf := make([]byte, 32<<10)
	var closeOnce sync.Once
	var funcs []js.Func

	readFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		return makePromise(func() (any, error) {
			n, err := c.Read(buf)
			if n > 0 {
				u8 := js.Global().Get("Uint8Array").New(n)
				js.CopyBytesToJS(u8, buf[:n])
				return u8, nil
			}
			if err == nil || errors.Is(err, io.EOF) {
				return js.Null(), nil
			}
			return nil, err
		})
	})

	writeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		if len(args) != 1 {
			return rejectedPromise(errors.New("write requires a Uint8Array"))
		}
		b := make([]byte, args[0].Get("length").Int())
		js.CopyBytesToGo(b, args[0])
		return makePromise(func() (any, error) {
			if _, err := c.Write(b); err != nil {
				return nil, err
			}
			return js.Undefined(), nil
		})
	})

	closeWriteFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		return makePromise(func() (any, error) {
			if cw, ok := c.(interface{ CloseWrite() error }); ok {
				if err := cw.CloseWrite(); err != nil {
					return nil, err
				}
			}
			return js.Undefined(), nil
		})
	})

	closeFn := js.FuncOf(func(this js.Value, args []js.Value) any {
		closeOnce.Do(func() {
			c.Close()
			go func() {
				// Release JS callbacks on next tick so any in-flight call settles cleanly.
				time.Sleep(100 * time.Millisecond)
				for _, fn := range funcs {
					fn.Release()
				}
			}()
		})
		return nil
	})

	funcs = []js.Func{readFn, writeFn, closeWriteFn, closeFn}

	return js.ValueOf(map[string]any{
		"read":       readFn,
		"write":      writeFn,
		"closeWrite": closeWriteFn,
		"close":      closeFn,
	})
}

func optString(v js.Value, name string) string {
	if p := v.Get(name); p.Type() == js.TypeString {
		return p.String()
	}
	return ""
}

func optLogf(v js.Value) logger.Logf {
	if v.Get("verbose").Truthy() {
		return log.Printf
	}
	return logger.Discard
}

func makePromise(f func() (any, error)) js.Value {
	handler := js.FuncOf(func(this js.Value, args []js.Value) any {
		resolve, reject := args[0], args[1]
		go func() {
			if res, err := f(); err == nil {
				resolve.Invoke(res)
			} else {
				reject.Invoke(js.Global().Get("Error").New(err.Error()))
			}
		}()
		return nil
	})
	defer handler.Release()
	return js.Global().Get("Promise").New(handler)
}

func rejectedPromise(err error) js.Value {
	return js.Global().Get("Promise").Call("reject", js.Global().Get("Error").New(err.Error()))
}
