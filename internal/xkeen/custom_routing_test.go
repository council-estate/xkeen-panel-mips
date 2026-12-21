package xkeen

import (
	"os"
	"path/filepath"
	"testing"
)

func TestNormalizeCustomRouting(t *testing.T) {
	in := CustomRouting{
		Order: []string{"proxy", "direct", "proxy"},
		Direct: RoutingGroup{
			Domains: []string{"https://MyBank.RU/login", "full:exact.ru", "keyword:sber", "regexp:^internal\\..*$", "ext:geosite_v2fly.dat:category-ru", "domain:mybank.ru"},
			IPs:     []string{"185.10.20.5/24", "1.2.3.4", "geoip:ru", "ext:geoip_v2fly.dat:ru"},
		},
		Proxy: RoutingGroup{
			Domains: []string{"*.example.ru", "geosite:openai"},
			IPs:     []string{"2001:db8::1"},
		},
		Block: RoutingGroup{
			Domains: []string{"regexp:^ads\\."},
			IPs:     []string{},
		},
	}

	got, err := NormalizeCustomRouting(in)
	if err != nil {
		t.Fatalf("NormalizeCustomRouting: %v", err)
	}

	// Order deduplicated with missing "block" appended
	wantOrder := []string{"proxy", "direct", "block"}
	for i, w := range wantOrder {
		if got.Order[i] != w {
			t.Errorf("Order = %v, want %v", got.Order, wantOrder)
			break
		}
	}

	// "https://MyBank.RU/login" and "domain:mybank.ru" collapse to one entry
	if len(got.Direct.Domains) != 5 || got.Direct.Domains[0] != "domain:mybank.ru" {
		t.Errorf("Direct.Domains = %v", got.Direct.Domains)
	}
	if len(got.Direct.IPs) != 4 || got.Direct.IPs[0] != "185.10.20.0/24" {
		t.Errorf("Direct.IPs = %v", got.Direct.IPs)
	}
	if len(got.Proxy.Domains) != 2 || got.Proxy.Domains[0] != "domain:example.ru" {
		t.Errorf("Proxy.Domains = %v", got.Proxy.Domains)
	}

	// Invalid regexp must be rejected
	if _, err := NormalizeCustomRouting(CustomRouting{
		Block: RoutingGroup{Domains: []string{"regexp:[unclosed"}},
	}); err == nil {
		t.Error("expected error for invalid regexp")
	}

	// Invalid IP must be rejected
	if _, err := NormalizeCustomRouting(CustomRouting{
		Direct: RoutingGroup{IPs: []string{"not-an-ip"}},
	}); err == nil {
		t.Error("expected error for invalid IP")
	}

	// Invalid ext geo format must be rejected
	if _, err := NormalizeCustomRouting(CustomRouting{
		Proxy: RoutingGroup{Domains: []string{"ext:broken"}},
	}); err == nil {
		t.Error("expected error for malformed ext: rule")
	}
}

func TestApplyCustomRoutingOrderAndPlacement(t *testing.T) {
	routing := map[string]interface{}{
		"domainStrategy": "AsIs",
		"rules": []interface{}{
			map[string]interface{}{"type": "field", "inboundTag": []interface{}{ProbeInboundTag}, "balancerTag": "proxy"},
			map[string]interface{}{"type": "field", "inboundTag": []interface{}{"redirect", "tproxy"}, "domain": []interface{}{"domain:claude.ai"}, "outboundTag": "site1-pin"},
			map[string]interface{}{"type": "field", "inboundTag": []interface{}{"redirect", "tproxy"}, "ip": []interface{}{"10.0.0.0/8", "192.168.0.0/16"}, "outboundTag": "direct"},
			map[string]interface{}{"type": "field", "inboundTag": []interface{}{"redirect", "tproxy"}, "domain": []interface{}{"domain:ru"}, "outboundTag": "direct"},
			map[string]interface{}{"type": "field", "inboundTag": []interface{}{"redirect", "tproxy"}, "balancerTag": "proxy"},
		},
	}
	doc := &routingDoc{
		path:    "05_routing.json",
		config:  map[string]interface{}{"routing": routing},
		routing: routing,
	}

	cfg := CustomRouting{
		Order:     []string{"proxy", "block", "direct"},
		BlockQUIC: true,
		Proxy:     RoutingGroup{Domains: []string{"domain:special.ru"}},
		Block:     RoutingGroup{Domains: []string{"regexp:^ads\\."}},
		Direct:    RoutingGroup{IPs: []string{"1.2.3.4"}},
	}

	if changed := applyCustomRoutingToDoc(doc, cfg, "balancerTag", "proxy"); !changed {
		t.Fatal("expected first apply to report changed=true")
	}
	if changed := applyCustomRoutingToDoc(doc, cfg, "balancerTag", "proxy"); changed {
		t.Fatal("expected identical second apply to report changed=false")
	}

	rules := asSlice(doc.routing["rules"])
	// 5 existing rules + 1 QUIC rule + 3 custom rules = 9
	if len(rules) != 9 {
		t.Fatalf("rules count = %d, want 9", len(rules))
	}

	// First 3 rules must stay: probe, site1-pin, LAN direct
	if !isProbeRule(rules[0].(map[string]interface{})) {
		t.Errorf("rule[0] should be probe: %+v", rules[0])
	}
	if !isSiteRule(rules[1].(map[string]interface{})) {
		t.Errorf("rule[1] should be site1-pin: %+v", rules[1])
	}
	if !isLocalDirectRule(rules[2].(map[string]interface{})) {
		t.Errorf("rule[2] should be LAN direct: %+v", rules[2])
	}

	// Rule 3 must be BlockQUIC (UDP/443 -> block)
	qr := rules[3].(map[string]interface{})
	if qr["ruleTag"] != "panel-route-block-quic" || qr["network"] != "udp" || qr["port"] != "443" || qr["outboundTag"] != "block" {
		t.Errorf("rule[3] should be block-quic: %+v", qr)
	}

	// Next 3 rules must match Order: proxy, block, direct (above domain:ru!)
	wantTags := []string{"panel-route-proxy-domain", "panel-route-block-domain", "panel-route-direct-ip"}
	for i, want := range wantTags {
		r := rules[4+i].(map[string]interface{})
		if r["ruleTag"] != want {
			t.Errorf("rule[%d].ruleTag = %v, want %s", 4+i, r["ruleTag"], want)
		}
		if len(stringsOf(r["inboundTag"])) != 2 {
			t.Errorf("rule[%d] did not inherit inboundTag: %+v", 4+i, r)
		}
	}
	if rules[4].(map[string]interface{})["balancerTag"] != "proxy" {
		t.Errorf("proxy custom rule target = %+v, want balancerTag=proxy", rules[4])
	}
	if rules[5].(map[string]interface{})["outboundTag"] != "block" {
		t.Errorf("block custom rule target = %+v, want outboundTag=block", rules[5])
	}
	if rules[6].(map[string]interface{})["outboundTag"] != "direct" {
		t.Errorf("direct custom rule target = %+v, want outboundTag=direct", rules[6])
	}

	// Clearing all custom rules leaves the original 5 rules intact
	if changed := applyCustomRoutingToDoc(doc, DefaultCustomRouting(), "balancerTag", "proxy"); !changed {
		t.Fatal("expected clearing rules to report changed=true")
	}
	if got := len(asSlice(doc.routing["rules"])); got != 5 {
		t.Fatalf("after clearing got %d rules, want 5", got)
	}
}

func TestRoutingStoreRoundtrip(t *testing.T) {
	dir := t.TempDir()
	store := NewRoutingStore(dir)
	if err := store.Load(); err != nil {
		t.Fatalf("initial Load: %v", err)
	}
	want := CustomRouting{
		Order:     []string{"direct", "proxy", "block"},
		BlockQUIC: true,
		Direct:    RoutingGroup{Domains: []string{"domain:bank.ru"}, IPs: []string{"1.2.3.4"}},
		Proxy:     RoutingGroup{Domains: []string{"domain:openai.com"}, IPs: []string{}},
		Block:     RoutingGroup{Domains: []string{"regexp:^ads\\."}, IPs: []string{}},
	}
	if err := store.Set(want); err != nil {
		t.Fatalf("Set: %v", err)
	}

	reloaded := NewRoutingStore(dir)
	if err := reloaded.Load(); err != nil {
		t.Fatalf("reload Load: %v", err)
	}
	got := reloaded.Get()
	if !got.BlockQUIC || len(got.Order) != 3 || got.Order[0] != "direct" || len(got.Direct.Domains) != 1 || got.Direct.Domains[0] != "domain:bank.ru" {
		t.Errorf("reloaded = %+v, want %+v", got, want)
	}
	if info := reloaded.BackupInfo(); info == nil || info.RuleCount != 0 {
		t.Fatalf("expected initial empty backup snapshot after first Set, got %+v", info)
	}

	// Second distinct Set saves `want` into backup
	next := CustomRouting{
		Order:     []string{"block", "direct", "proxy"},
		BlockQUIC: false,
		Direct:    RoutingGroup{Domains: []string{"domain:gosuslugi.ru"}, IPs: []string{}},
		Proxy:     RoutingGroup{Domains: []string{}, IPs: []string{}},
		Block:     RoutingGroup{Domains: []string{}, IPs: []string{}},
	}
	if err := reloaded.Set(next); err != nil {
		t.Fatalf("second Set: %v", err)
	}
	backup, ok := reloaded.Backup()
	if !ok {
		t.Fatal("expected backup to exist after second Set")
	}
	if !backup.Routing.BlockQUIC || backup.Routing.RuleCount() != 4 {
		t.Fatalf("backup = %+v, want 4 rules and BlockQUIC=true", backup.Routing)
	}

	// Saving identical config must not overwrite backup with `next`
	if err := reloaded.Set(next); err != nil {
		t.Fatalf("identical Set: %v", err)
	}
	backupAfterSame, ok := reloaded.Backup()
	if !ok || backupAfterSame.Routing.RuleCount() != 4 {
		t.Fatalf("identical Set overwrote backup: %+v", backupAfterSame)
	}

	// Reload from disk preserves backup
	reloaded2 := NewRoutingStore(dir)
	if err := reloaded2.Load(); err != nil {
		t.Fatalf("second reload Load: %v", err)
	}
	if info := reloaded2.BackupInfo(); info == nil || info.RuleCount != 4 || !info.BlockQUIC {
		t.Fatalf("reloaded backup info = %+v, want RuleCount=4 BlockQUIC=true", info)
	}
}

func TestDomainStrategyNormalizationAndApply(t *testing.T) {
	norm, err := NormalizeCustomRouting(CustomRouting{DomainStrategy: "ipondemand"})
	if err != nil || norm.DomainStrategy != "IPOnDemand" {
		t.Fatalf("got (%q, %v), want (IPOnDemand, nil)", norm.DomainStrategy, err)
	}
	if _, err := NormalizeCustomRouting(CustomRouting{DomainStrategy: "bogus"}); err == nil {
		t.Fatal("expected error for invalid domainStrategy")
	}

	doc := &routingDoc{
		config: map[string]interface{}{
			"routing": map[string]interface{}{
				"domainStrategy": "AsIs",
				"rules": []interface{}{
					map[string]interface{}{"type": "field", "inboundTag": []interface{}{"tproxy"}, "balancerTag": "proxy"},
				},
			},
		},
	}
	doc.routing = doc.config["routing"].(map[string]interface{})
	if changed := applyCustomRoutingToDoc(doc, norm, "balancerTag", "proxy"); !changed {
		t.Fatal("expected strategy change to report changed=true")
	}
	if got := doc.routing["domainStrategy"]; got != "IPOnDemand" {
		t.Fatalf("routing.domainStrategy = %v, want IPOnDemand", got)
	}

	btRules := buildCustomRules(CustomRouting{DirectBittorrent: true}, []interface{}{"tproxy"}, "balancerTag", "proxy")
	if len(btRules) != 1 {
		t.Fatalf("expected 1 bittorrent rule, got %d", len(btRules))
	}
	btr := btRules[0].(map[string]interface{})
	if btr["ruleTag"] != "panel-route-direct-bittorrent" || btr["outboundTag"] != "direct" {
		t.Fatalf("unexpected bittorrent rule: %+v", btr)
	}
}

func TestRoutingNamedGroupsAndExternalRules(t *testing.T) {
	in := CustomRouting{
		Order: []string{RouteBlock, RouteDirect, RouteProxy},
		Direct: RoutingGroup{
			Domains: []string{"example.ru"},
			IPs:     []string{},
			Groups: []RoutingNamedGroup{
				{
					Name:    "PoE 2",
					Domains: []string{"mos.login.pathofexile2.com", "keyword:pathofexile2"},
					IPs:     []string{"134.168.255.9", "134.168.255.10"},
				},
			},
		},
	}
	norm, err := NormalizeCustomRouting(in)
	if err != nil {
		t.Fatalf("NormalizeCustomRouting: %v", err)
	}
	if norm.RuleCount() != 5 {
		t.Fatalf("RuleCount() = %d, want 5", norm.RuleCount())
	}
	if len(norm.Direct.Groups) != 1 || norm.Direct.Groups[0].Name != "PoE 2" {
		t.Fatalf("unexpected groups: %+v", norm.Direct.Groups)
	}

	rules := buildCustomRules(norm, []interface{}{"tproxy"}, "balancerTag", "balancer")
	if len(rules) != 2 {
		t.Fatalf("expected 2 flattened rules (domain + ip), got %d", len(rules))
	}
	if got := len(stringsOf(rules[0].(map[string]interface{})["domain"])); got != 3 {
		t.Fatalf("flattened domains = %d, want 3", got)
	}
	if got := len(stringsOf(rules[1].(map[string]interface{})["ip"])); got != 2 {
		t.Fatalf("flattened ips = %d, want 2", got)
	}

	// External rules extraction skips panel-probe and panel-route-*, keeps manual/local/default rules
	sample := []interface{}{
		map[string]interface{}{"inboundTag": []interface{}{"panel-probe"}, "balancerTag": "balancer"},
		map[string]interface{}{"inboundTag": []interface{}{"redirect", "tproxy"}, "ip": []interface{}{"10.0.0.0/8"}, "outboundTag": "direct"},
		map[string]interface{}{"ruleTag": "panel-route-direct-domain", "domain": []interface{}{"domain:a.ru"}, "outboundTag": "direct"},
		map[string]interface{}{"inboundTag": []interface{}{"redirect", "tproxy"}, "domain": []interface{}{"domain:ru", "ext:geosite_v2fly.dat:category-ru"}, "outboundTag": "direct"},
		map[string]interface{}{"inboundTag": []interface{}{"redirect", "tproxy"}, "balancerTag": "balancer"},
	}
	ext := extractExternalRules(sample)
	if len(ext) != 3 {
		t.Fatalf("extractExternalRules = %d, want 3: %+v", len(ext), ext)
	}
	if ext[0].Kind != "local" || ext[1].Kind != "external" || ext[2].Kind != "default" {
		t.Fatalf("unexpected external kinds: %+v", ext)
	}
	if ext[1].Importable {
		t.Fatal("default RU/BY rule must not be marked importable")
	}

	// Test AdoptExternalRule end-to-end on a temp routing file
	dir := t.TempDir()
	confDir := filepath.Join(dir, "xray", "configs")
	if err := os.MkdirAll(confDir, 0755); err != nil {
		t.Fatal(err)
	}
	routingPath := filepath.Join(confDir, "05_routing.json")
	rawRouting := `{
  "routing": {
    "domainStrategy": "AsIs",
    "rules": [
      { "type": "field", "inboundTag": ["tproxy"], "ip": ["10.0.0.0/8"], "outboundTag": "direct" },
      { "type": "field", "inboundTag": ["tproxy"], "domain": ["domain:custom-old.com"], "outboundTag": "block" },
      { "type": "field", "inboundTag": ["tproxy"], "domain": ["domain:ru"], "outboundTag": "direct" },
      { "type": "field", "inboundTag": ["tproxy"], "balancerTag": "balancer" }
    ]
  }
}`
	if err := os.WriteFile(routingPath, []byte(rawRouting), 0644); err != nil {
		t.Fatal(err)
	}
	rt := Runtime{Core: CoreXray, XrayConfDir: confDir, RoutingFile: routingPath}
	top := Topology{Mode: TopologyPool, BalancerTag: "balancer"}
	store := NewRoutingStore(filepath.Join(dir, "data"))

	// Local rule #1 must be rejected
	if _, _, err := AdoptExternalRule(rt, top, store, 1, ""); err == nil {
		t.Fatal("expected local rule #1 to be rejected")
	}
	// Baseline RU rule #3 must be rejected
	if _, _, err := AdoptExternalRule(rt, top, store, 3, ""); err == nil {
		t.Fatal("expected RU baseline rule #3 to be rejected")
	}
	// Manual block rule #2 must be adopted and removed from external rules
	norm2, changed, err := AdoptExternalRule(rt, top, store, 2, "Старые правила")
	if err != nil || !changed {
		t.Fatalf("AdoptExternalRule(#2) = (%+v, %v, %v)", norm2, changed, err)
	}
	if len(norm2.Block.Groups) != 1 || norm2.Block.Groups[0].Name != "Старые правила" || len(norm2.Block.Groups[0].Domains) != 1 {
		t.Fatalf("unexpected adopted block groups: %+v", norm2.Block.Groups)
	}
	remainingExt := ExternalRoutingRules(rt, top)
	if len(remainingExt) != 3 {
		t.Fatalf("remaining external rules = %d, want 3 (local + RU + default)", len(remainingExt))
	}
}
