package xkeen

import (
	"context"
	"encoding/binary"
	"net"
	"os"
	"path/filepath"
	"testing"
)

// Minimal protobuf encoder helpers for building real geosite.dat and geoip.dat test fixtures.
func pbVarint(field uint64, val uint64) []byte {
	var out []byte
	out = binary.AppendUvarint(out, (field<<3)|0)
	out = binary.AppendUvarint(out, val)
	return out
}

func pbBytes(field uint64, b []byte) []byte {
	var out []byte
	out = binary.AppendUvarint(out, (field<<3)|2)
	out = binary.AppendUvarint(out, uint64(len(b)))
	out = append(out, b...)
	return out
}

func pbString(field uint64, s string) []byte {
	return pbBytes(field, []byte(s))
}

func makeGeoSiteDat(entries []struct {
	code    string
	domains []struct {
		typ   uint64
		val   string
		attrs []string
	}
}) []byte {
	var list []byte
	for _, e := range entries {
		var gs []byte
		gs = append(gs, pbString(1, e.code)...)
		for _, d := range e.domains {
			var dm []byte
			dm = append(dm, pbVarint(1, d.typ)...)
			dm = append(dm, pbString(2, d.val)...)
			for _, a := range d.attrs {
				var attr []byte
				attr = append(attr, pbString(1, a)...)
				attr = append(attr, pbVarint(2, 1)...)
				dm = append(dm, pbBytes(3, attr)...)
			}
			gs = append(gs, pbBytes(2, dm)...)
		}
		list = append(list, pbBytes(1, gs)...)
	}
	return list
}

func makeGeoIPDat(entries []struct {
	code    string
	cidrs   []string
	reverse bool
}) []byte {
	var list []byte
	for _, e := range entries {
		var gi []byte
		gi = append(gi, pbString(1, e.code)...)
		for _, c := range e.cidrs {
			_, ipNet, err := net.ParseCIDR(c)
			if err != nil {
				panic(err)
			}
			ipBytes := ipNet.IP.To4()
			if ipBytes == nil {
				ipBytes = ipNet.IP.To16()
			}
			ones, _ := ipNet.Mask.Size()
			var cidr []byte
			cidr = append(cidr, pbBytes(1, ipBytes)...)
			cidr = append(cidr, pbVarint(2, uint64(ones))...)
			gi = append(gi, pbBytes(2, cidr)...)
		}
		if e.reverse {
			gi = append(gi, pbVarint(3, 1)...)
		}
		list = append(list, pbBytes(1, gi)...)
	}
	return list
}

func TestGeoDatMatchers(t *testing.T) {
	dir := t.TempDir()
	geositePath := filepath.Join(dir, "geosite_v2fly.dat")
	geoipPath := filepath.Join(dir, "geoip_v2fly.dat")

	gsBytes := makeGeoSiteDat([]struct {
		code    string
		domains []struct {
			typ   uint64
			val   string
			attrs []string
		}
	}{
		{
			code: "OTHER",
			domains: []struct {
				typ   uint64
				val   string
				attrs []string
			}{
				{typ: 2, val: "example.org"},
			},
		},
		{
			code: "CATEGORY-RU",
			domains: []struct {
				typ   uint64
				val   string
				attrs []string
			}{
				{typ: 2, val: "vk.com", attrs: []string{"ru"}},
				{typ: 3, val: "exact.bank.test", attrs: []string{"ads"}},
				{typ: 1, val: `^pay\d+\.sber\.test$`},
			},
		},
	})
	if err := os.WriteFile(geositePath, gsBytes, 0644); err != nil {
		t.Fatal(err)
	}

	giBytes := makeGeoIPDat([]struct {
		code    string
		cidrs   []string
		reverse bool
	}{
		{code: "US", cidrs: []string{"8.8.8.0/24"}},
		{code: "RU", cidrs: []string{"77.88.0.0/18", "2a02:6b8::/32"}},
	})
	if err := os.WriteFile(geoipPath, giBytes, 0644); err != nil {
		t.Fatal(err)
	}

	// Match geosite domain + subdomain
	ok, desc, err := matchGeoSiteFile(geositePath, "category-ru", nil, "m.vk.com")
	if err != nil || !ok || desc != "domain:vk.com" {
		t.Fatalf("m.vk.com: ok=%v desc=%q err=%v", ok, desc, err)
	}

	// Match with @!ads attribute filter
	_, attrs := splitGeoTagAttrs("category-ru@!ads")
	ok, _, err = matchGeoSiteFile(geositePath, "category-ru", attrs, "exact.bank.test")
	if err != nil || ok {
		t.Fatalf("expected @!ads to exclude exact.bank.test, got ok=%v err=%v", ok, err)
	}

	// Match regex inside geosite
	ok, desc, err = matchGeoSiteFile(geositePath, "category-ru", nil, "pay42.sber.test")
	if err != nil || !ok || desc != `regexp:^pay\d+\.sber\.test$` {
		t.Fatalf("pay42.sber.test: ok=%v desc=%q err=%v", ok, desc, err)
	}

	// Match GeoIP IPv4 and IPv6
	ok, cidr, err := matchGeoIPFile(geoipPath, "ru", net.ParseIP("77.88.55.242"))
	if err != nil || !ok || cidr != "77.88.0.0/18" {
		t.Fatalf("77.88.55.242: ok=%v cidr=%q err=%v", ok, cidr, err)
	}
	ok, cidr, err = matchGeoIPFile(geoipPath, "ru", net.ParseIP("2a02:6b8::2:242"))
	if err != nil || !ok || cidr != "2a02:6b8::/32" {
		t.Fatalf("2a02:6b8::2:242: ok=%v cidr=%q err=%v", ok, cidr, err)
	}
	ok, _, err = matchGeoIPFile(geoipPath, "ru", net.ParseIP("1.1.1.1"))
	if err != nil || ok {
		t.Fatalf("1.1.1.1 should not match RU, got ok=%v err=%v", ok, err)
	}

	// ListGeoDatTags + IsGeoIPFileName
	rt := Runtime{XrayConfDir: filepath.Join(filepath.Dir(dir), "configs")}
	datSub := filepath.Join(filepath.Dir(rt.XrayConfDir), "dat")
	if err := os.MkdirAll(datSub, 0755); err == nil {
		_ = os.WriteFile(filepath.Join(datSub, "geosite_v2fly.dat"), gsBytes, 0644)
		tags, err := ListGeoDatTags(rt, "geosite_v2fly.dat")
		if err != nil || len(tags) != 2 || tags[0] != "category-ru" || tags[1] != "other" {
			t.Fatalf("ListGeoDatTags = (%v, %v), want [category-ru other]", tags, err)
		}
	}
	if !IsGeoIPFileName("zkeenip.dat") || !IsGeoIPFileName("geoip_v2fly.dat") || IsGeoIPFileName("geosite_zkeen.dat") {
		t.Fatal("IsGeoIPFileName classification failed")
	}
}

func TestCheckRoute(t *testing.T) {
	root := t.TempDir()
	confDir := filepath.Join(root, "xray", "configs")
	datDir := filepath.Join(root, "xray", "dat")
	xkeenDir := filepath.Join(root, "xkeen")
	if err := os.MkdirAll(confDir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(datDir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(xkeenDir, 0755); err != nil {
		t.Fatal(err)
	}

	// Write synthetic geosite & geoip files
	gsBytes := makeGeoSiteDat([]struct {
		code    string
		domains []struct {
			typ   uint64
			val   string
			attrs []string
		}
	}{
		{
			code: "CATEGORY-RU",
			domains: []struct {
				typ   uint64
				val   string
				attrs []string
			}{
				{typ: 2, val: "vk.invalid"},
			},
		},
	})
	if err := os.WriteFile(filepath.Join(datDir, "geosite_v2fly.dat"), gsBytes, 0644); err != nil {
		t.Fatal(err)
	}
	giBytes := makeGeoIPDat([]struct {
		code    string
		cidrs   []string
		reverse bool
	}{
		{code: "RU", cidrs: []string{"77.88.0.0/18"}},
	})
	if err := os.WriteFile(filepath.Join(datDir, "geoip_v2fly.dat"), giBytes, 0644); err != nil {
		t.Fatal(err)
	}

	// Write ip_exclude.lst
	if err := os.WriteFile(filepath.Join(xkeenDir, "ip_exclude.lst"), []byte("# excluded\n203.0.113.0/24\n"), 0644); err != nil {
		t.Fatal(err)
	}

	// Write 05_routing.json
	routingJSON := `{
  "routing": {
    "domainStrategy": "AsIs",
    "rules": [
      { "type": "field", "inboundTag": ["panel-probe"], "balancerTag": "proxy" },
      { "type": "field", "ruleTag": "site1", "inboundTag": ["redirect", "tproxy"], "domain": ["domain:claude.invalid"], "outboundTag": "site1-pin" },
      { "type": "field", "inboundTag": ["redirect", "tproxy"], "ip": ["10.0.0.0/8", "192.168.0.0/16"], "outboundTag": "direct" },
      { "type": "field", "ruleTag": "panel-route-block-quic", "inboundTag": ["redirect", "tproxy"], "network": "udp", "port": "443", "outboundTag": "block" },
      { "type": "field", "inboundTag": ["redirect", "tproxy"], "domain": ["domain:ru", "ext:geosite_v2fly.dat:category-ru"], "outboundTag": "direct" },
      { "type": "field", "inboundTag": ["redirect", "tproxy"], "ip": ["ext:geoip_v2fly.dat:ru"], "outboundTag": "direct" },
      { "type": "field", "inboundTag": ["redirect", "tproxy"], "balancerTag": "proxy" }
    ]
  }
}`
	routingPath := filepath.Join(confDir, "05_routing.json")
	if err := os.WriteFile(routingPath, []byte(routingJSON), 0644); err != nil {
		t.Fatal(err)
	}

	rt := Runtime{
		Core:        CoreXray,
		XrayConfDir: confDir,
		RoutingFile: routingPath,
		XkeenJSON:   filepath.Join(xkeenDir, "xkeen.json"),
	}
	top := Topology{Mode: TopologyPool, BalancerTag: "proxy"}
	ctx := context.Background()

	// 1. XKeen ip_exclude.lst takes precedence over Xray
	res, err := CheckRoute(ctx, rt, top, "203.0.113.42", nil)
	if err != nil {
		t.Fatalf("ip_exclude check: %v", err)
	}
	if res.Verdict.Action != RouteDirect || res.Verdict.Source != "xkeen_exclude" {
		t.Fatalf("203.0.113.42 = %+v, want direct via xkeen_exclude", res.Verdict)
	}

	// 2. Local LAN IP
	res, err = CheckRoute(ctx, rt, top, "192.168.1.1", nil)
	if err != nil {
		t.Fatalf("LAN check: %v", err)
	}
	if res.Verdict.Action != RouteDirect || res.Verdict.Source != "local" {
		t.Fatalf("192.168.1.1 = %+v, want direct via local", res.Verdict)
	}

	// 3. GeoIP RU match (and Block QUIC udp/443 rule must NOT hijack normal check)
	res, err = CheckRoute(ctx, rt, top, "77.88.55.242", nil)
	if err != nil {
		t.Fatalf("geoip ru check: %v", err)
	}
	if res.Verdict.Action != RouteDirect || res.Verdict.MatchedExpr != "ext:geoip_v2fly.dat:ru" {
		t.Fatalf("77.88.55.242 = %+v, want direct via ext:geoip_v2fly.dat:ru", res.Verdict)
	}

	// 4. Sites tab rule
	res, err = CheckRoute(ctx, rt, top, "https://api.claude.invalid/v1/messages", nil)
	if err != nil {
		t.Fatalf("site check: %v", err)
	}
	if res.Verdict.Action != RouteProxy || res.Verdict.Source != "site" || res.Verdict.Target != "site1-pin" {
		t.Fatalf("claude.invalid = %+v, want proxy via site1-pin", res.Verdict)
	}

	// 5. Geosite category-ru match
	res, err = CheckRoute(ctx, rt, top, "vk.invalid", nil)
	if err != nil {
		t.Fatalf("geosite check: %v", err)
	}
	if res.Verdict.Action != RouteDirect || res.Verdict.MatchedExpr != "ext:geosite_v2fly.dat:category-ru" || res.Verdict.MatchedItem != "domain:vk.invalid" {
		t.Fatalf("vk.invalid = %+v, want direct via geosite", res.Verdict)
	}

	// 6. Unmatched domain falls through to proxy balancer
	res, err = CheckRoute(ctx, rt, top, "unknown.invalid", nil)
	if err != nil {
		t.Fatalf("catch-all check: %v", err)
	}
	if res.Verdict.Action != RouteProxy || res.Verdict.Source != "default" {
		t.Fatalf("unknown.invalid = %+v, want proxy default", res.Verdict)
	}

	// 7. Draft simulation overrides active rules without modifying disk
	draft := &CustomRouting{
		Order: []string{RouteBlock, RouteDirect, RouteProxy},
		Block: RoutingGroup{Domains: []string{"domain:unknown.invalid"}, IPs: []string{}},
	}
	res, err = CheckRoute(ctx, rt, top, "sub.unknown.invalid", draft)
	if err != nil {
		t.Fatalf("draft check: %v", err)
	}
	if !res.SimulatedDraft || res.Verdict.Action != RouteBlock || res.Verdict.Source != "custom" {
		t.Fatalf("draft sub.unknown.invalid = %+v, want block via custom", res)
	}
}
