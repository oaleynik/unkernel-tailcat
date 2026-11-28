package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net"
	"net/netip"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/tailscale/tailcat"
	"tailscale.com/types/logger"
)

func main() {
	verbose := flag.Bool("verbose", false, "enable verbose tailcat library logging")
	logConns := flag.Bool("log", true, "log forwarded TCP/UDP connections")
	derpMapURL := flag.String("derpmap-url", tailcat.DefaultDERPMapURL, "DERP map URL")
	flag.Parse()

	logf := logger.Discard
	if *verbose {
		logf = log.Printf
	}

	pk := tailcat.NewPrivateKey()
	pk.Public.RegionID = -1 // auto-pick nearest DERP region

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	ci := pk.Public
	if err := ci.Expand(ctx, tailcat.ExpandForServer, tailcat.DERPMapURL(*derpMapURL)); err != nil {
		cancel()
		log.Fatalf("failed to pick DERP region: %v", err)
	}
	cancel()

	reg := ci.Region[0]
	fullInfo := ci
	fullInfo.RegionID = 0 // embed full DERP node metadata so browser connects with zero extra DERP map fetch

	srv := &tailcat.Server{
		Key:          pk.Private,
		PresharedKey: pk.Public.PresharedKey,
		Region:       reg,
		Logf:         logf,
		OnTCPForward: func(dst netip.AddrPort) func(net.Conn) {
			return func(c net.Conn) {
				if *logConns {
					log.Printf("[tcp] -> %s", dst)
				}
				upstream, err := net.DialTimeout("tcp", dst.String(), 15*time.Second)
				if err != nil {
					if *logConns {
						log.Printf("[tcp] %s failed: %v", dst, err)
					}
					c.Close()
					return
				}
				tailcat.ProxyConns(c, upstream)
			}
		},
		OnUDPForward: func(dst netip.AddrPort) func(tailcat.ConnPacketConn) {
			return func(c tailcat.ConnPacketConn) {
				if *logConns {
					log.Printf("[udp] -> %s", dst)
				}
				upstream, err := net.DialUDP("udp", nil, net.UDPAddrFromAddrPort(dst))
				if err != nil {
					if *logConns {
						log.Printf("[udp] %s failed: %v", dst, err)
					}
					c.Close()
					return
				}
				tailcat.ProxyPacketConns(c, upstream)
			}
		},
	}

	if err := srv.Start(); err != nil {
		log.Fatalf("tailcat Server.Start: %v", err)
	}
	defer srv.Close()

	fmt.Printf("\nTailcat exit-node ready (region %d: %s)\n", reg.RegionID, reg.RegionName)
	fmt.Printf("Paste this address into the playground toolbar:\n\n  %s\n\n", fullInfo.Addr())
	fmt.Println("Press Ctrl-C to stop.")

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	<-sig
}
