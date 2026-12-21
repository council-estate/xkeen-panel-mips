package xkeen

import (
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	RouteBlock  = "block"
	RouteDirect = "direct"
	RouteProxy  = "proxy"

	customRouteTagPrefix = "panel-route-"
)

// routingFileMu serializes read-modify-write updates to Xray's routing config
// across Sites, CustomRouting, EnsureProbeRoute, and Pool mode switches.
var routingFileMu sync.Mutex

var defaultRouteOrder = []string{RouteBlock, RouteDirect, RouteProxy}

// RoutingNamedGroup holds a user-named subgroup of domain and IP/CIDR rules
// inside direct, proxy, or block (for example "Банки", "PoE 2", "Кино").
type RoutingNamedGroup struct {
	Name    string   `json:"name"`
	Domains []string `json:"domains"`
	IPs     []string `json:"ips"`
}

// RoutingGroup holds domain and IP/CIDR matchers for one routing target (direct, proxy, or block),
// plus optional user-named subgroups that are flattened into the same Xray rule.
type RoutingGroup struct {
	Domains []string            `json:"domains"`
	IPs     []string            `json:"ips"`
	Groups  []RoutingNamedGroup `json:"groups,omitempty"`
}

func (g RoutingGroup) count() int {
	n := len(g.Domains) + len(g.IPs)
	for _, sub := range g.Groups {
		n += len(sub.Domains) + len(sub.IPs)
	}
	return n
}

func (g RoutingGroup) allDomains() []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(g.Domains))
	for _, d := range g.Domains {
		if !seen[d] {
			seen[d] = true
			out = append(out, d)
		}
	}
	for _, sub := range g.Groups {
		for _, d := range sub.Domains {
			if !seen[d] {
				seen[d] = true
				out = append(out, d)
			}
		}
	}
	return out
}

func (g RoutingGroup) allIPs() []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(g.IPs))
	for _, ip := range g.IPs {
		if !seen[ip] {
			seen[ip] = true
			out = append(out, ip)
		}
	}
	for _, sub := range g.Groups {
		for _, ip := range sub.IPs {
			if !seen[ip] {
				seen[ip] = true
				out = append(out, ip)
			}
		}
	}
	return out
}

// CustomRouting is the user-managed routing configuration persisted in data/routing.json
// and rendered into Xray's 05_routing.json in the exact Order specified.
type CustomRouting struct {
	Order            []string     `json:"order"`
	DomainStrategy   string       `json:"domain_strategy,omitempty"`
	BlockQUIC        bool         `json:"block_quic"`
	DirectBittorrent bool         `json:"direct_bittorrent,omitempty"`
	Direct           RoutingGroup `json:"direct"`
	Proxy            RoutingGroup `json:"proxy"`
	Block            RoutingGroup `json:"block"`
}

// RuleCount returns the total number of domain and IP rules across all three groups.
func (c CustomRouting) RuleCount() int {
	return c.Direct.count() + c.Proxy.count() + c.Block.count()
}

// RoutingBackup stores the previous CustomRouting snapshot saved right before an update.
type RoutingBackup struct {
	SavedAt time.Time     `json:"saved_at"`
	Routing CustomRouting `json:"routing"`
}

// RoutingBackupInfo summarizes the available rollback snapshot for the UI.
type RoutingBackupInfo struct {
	SavedAt   time.Time `json:"saved_at"`
	RuleCount int       `json:"rule_count"`
	BlockQUIC bool      `json:"block_quic"`
}

func DefaultCustomRouting() CustomRouting {
	return CustomRouting{
		Order:  append([]string(nil), defaultRouteOrder...),
		Direct: RoutingGroup{Domains: []string{}, IPs: []string{}},
		Proxy:  RoutingGroup{Domains: []string{}, IPs: []string{}},
		Block:  RoutingGroup{Domains: []string{}, IPs: []string{}},
	}
}

func (c CustomRouting) group(name string) RoutingGroup {
	switch name {
	case RouteBlock:
		return c.Block
	case RouteDirect:
		return c.Direct
	case RouteProxy:
		return c.Proxy
	default:
		return RoutingGroup{}
	}
}

// RoutingStore persists CustomRouting in data/routing.json and keeps the
// previous snapshot in data/routing.prev.json for one-click rollback.
type RoutingStore struct {
	path       string
	backupPath string
	mu         sync.RWMutex
	cfg        CustomRouting
	backup     *RoutingBackup
}

func NewRoutingStore(dataDir string) *RoutingStore {
	return &RoutingStore{
		path:       filepath.Join(dataDir, "routing.json"),
		backupPath: filepath.Join(dataDir, "routing.prev.json"),
		cfg:        DefaultCustomRouting(),
	}
}

func (s *RoutingStore) Load() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.backup = loadRoutingBackup(s.backupPath)

	data, err := os.ReadFile(s.path)
	if err != nil {
		if os.IsNotExist(err) {
			s.cfg = DefaultCustomRouting()
			return nil
		}
		return err
	}

	var loaded CustomRouting
	if err := json.Unmarshal(data, &loaded); err != nil {
		return err
	}
	norm, err := NormalizeCustomRouting(loaded)
	if err != nil {
		// Keep a valid default order even if an older file had strange entries
		s.cfg = loaded
		s.cfg.Order = normalizeRouteOrder(loaded.Order)
		return nil
	}
	s.cfg = norm
	return nil
}

func loadRoutingBackup(path string) *RoutingBackup {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var b RoutingBackup
	if err := json.Unmarshal(data, &b); err != nil {
		return nil
	}
	if norm, err := NormalizeCustomRouting(b.Routing); err == nil {
		b.Routing = norm
	} else {
		b.Routing.Order = normalizeRouteOrder(b.Routing.Order)
	}
	return &b
}

func (s *RoutingStore) Get() CustomRouting {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return cloneCustomRouting(s.cfg)
}

func (s *RoutingStore) Backup() (RoutingBackup, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.backup == nil {
		return RoutingBackup{}, false
	}
	return RoutingBackup{
		SavedAt: s.backup.SavedAt,
		Routing: cloneCustomRouting(s.backup.Routing),
	}, true
}

func (s *RoutingStore) BackupInfo() *RoutingBackupInfo {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.backup == nil {
		return nil
	}
	return &RoutingBackupInfo{
		SavedAt:   s.backup.SavedAt,
		RuleCount: s.backup.Routing.RuleCount(),
		BlockQUIC: s.backup.Routing.BlockQUIC,
	}
}

func (s *RoutingStore) Set(cfg CustomRouting) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if err := os.MkdirAll(filepath.Dir(s.path), 0700); err != nil {
		return err
	}

	var nextBackup *RoutingBackup
	if !equalCustomRouting(s.cfg, cfg) {
		snap := RoutingBackup{
			SavedAt: time.Now().UTC(),
			Routing: cloneCustomRouting(s.cfg),
		}
		if bData, err := json.MarshalIndent(snap, "", "  "); err == nil {
			if err := writeFileAtomic(s.backupPath, bData, 0600); err == nil {
				nextBackup = &snap
			}
		}
	}

	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	if err := writeFileAtomic(s.path, data, 0600); err != nil {
		return err
	}
	if nextBackup != nil {
		s.backup = nextBackup
	}
	s.cfg = cloneCustomRouting(cfg)
	return nil
}

func equalCustomRouting(a, b CustomRouting) bool {
	if a.BlockQUIC != b.BlockQUIC || a.DirectBittorrent != b.DirectBittorrent || a.DomainStrategy != b.DomainStrategy {
		return false
	}
	return equalStringSlices(a.Order, b.Order) &&
		equalRoutingGroup(a.Direct, b.Direct) &&
		equalRoutingGroup(a.Proxy, b.Proxy) &&
		equalRoutingGroup(a.Block, b.Block)
}

func equalRoutingGroup(a, b RoutingGroup) bool {
	if !equalStringSlices(a.Domains, b.Domains) || !equalStringSlices(a.IPs, b.IPs) || len(a.Groups) != len(b.Groups) {
		return false
	}
	for i := range a.Groups {
		if a.Groups[i].Name != b.Groups[i].Name ||
			!equalStringSlices(a.Groups[i].Domains, b.Groups[i].Domains) ||
			!equalStringSlices(a.Groups[i].IPs, b.Groups[i].IPs) {
			return false
		}
	}
	return true
}

func equalStringSlices(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func cloneRoutingGroup(g RoutingGroup) RoutingGroup {
	out := RoutingGroup{
		Domains: append([]string(nil), g.Domains...),
		IPs:     append([]string(nil), g.IPs...),
	}
	if len(g.Groups) > 0 {
		out.Groups = make([]RoutingNamedGroup, len(g.Groups))
		for i, sub := range g.Groups {
			out.Groups[i] = RoutingNamedGroup{
				Name:    sub.Name,
				Domains: append([]string(nil), sub.Domains...),
				IPs:     append([]string(nil), sub.IPs...),
			}
		}
	}
	return out
}

func cloneCustomRouting(c CustomRouting) CustomRouting {
	return CustomRouting{
		Order:            append([]string(nil), c.Order...),
		DomainStrategy:   c.DomainStrategy,
		BlockQUIC:        c.BlockQUIC,
		DirectBittorrent: c.DirectBittorrent,
		Direct:           cloneRoutingGroup(c.Direct),
		Proxy:            cloneRoutingGroup(c.Proxy),
		Block:            cloneRoutingGroup(c.Block),
	}
}

func normalizeRouteOrder(order []string) []string {
	allowed := map[string]bool{RouteBlock: true, RouteDirect: true, RouteProxy: true}
	seen := map[string]bool{}
	out := make([]string, 0, 3)
	for _, item := range order {
		item = strings.ToLower(strings.TrimSpace(item))
		if allowed[item] && !seen[item] {
			seen[item] = true
			out = append(out, item)
		}
	}
	for _, fallback := range defaultRouteOrder {
		if !seen[fallback] {
			out = append(out, fallback)
		}
	}
	return out
}

func normalizeDomainStrategy(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", nil
	}
	switch strings.ToLower(s) {
	case "asis":
		return "AsIs", nil
	case "ipifnonmatch":
		return "IPIfNonMatch", nil
	case "ipondemand":
		return "IPOnDemand", nil
	default:
		return "", fmt.Errorf("неизвестная стратегия маршрутизации %q (допустимы AsIs, IPIfNonMatch, IPOnDemand)", raw)
	}
}

// CurrentDomainStrategy reads the active domainStrategy from Xray's routing config (defaults to "AsIs").
func CurrentDomainStrategy(rt Runtime, top Topology) string {
	if rt.Core != CoreXray {
		return "AsIs"
	}
	targetKey, targetVal, ok := probeTarget(top)
	if !ok {
		return "AsIs"
	}
	routingFileMu.Lock()
	doc, err := findRoutingDoc(rt, ruleTargets(targetKey, targetVal))
	routingFileMu.Unlock()
	if err != nil {
		return "AsIs"
	}
	raw, _ := doc.routing["domainStrategy"].(string)
	if norm, err := normalizeDomainStrategy(raw); err == nil && norm != "" {
		return norm
	}
	return "AsIs"
}

// NormalizeCustomRouting validates and normalizes order, strategy, domains, and IPs.
func NormalizeCustomRouting(in CustomRouting) (CustomRouting, error) {
	strategy, err := normalizeDomainStrategy(in.DomainStrategy)
	if err != nil {
		return CustomRouting{}, err
	}
	out := CustomRouting{
		Order:            normalizeRouteOrder(in.Order),
		DomainStrategy:   strategy,
		BlockQUIC:        in.BlockQUIC,
		DirectBittorrent: in.DirectBittorrent,
	}
	if out.Direct, err = normalizeGroup(in.Direct, "direct"); err != nil {
		return CustomRouting{}, err
	}
	if out.Proxy, err = normalizeGroup(in.Proxy, "proxy"); err != nil {
		return CustomRouting{}, err
	}
	if out.Block, err = normalizeGroup(in.Block, "block"); err != nil {
		return CustomRouting{}, err
	}
	return out, nil
}

func normalizeGroup(g RoutingGroup, label string) (RoutingGroup, error) {
	domains := make([]string, 0, len(g.Domains))
	seenDom := map[string]bool{}
	for _, raw := range g.Domains {
		val, err := validateDomainRule(raw)
		if err != nil {
			return RoutingGroup{}, fmt.Errorf("%s: %w", label, err)
		}
		if val == "" || seenDom[val] {
			continue
		}
		seenDom[val] = true
		domains = append(domains, val)
	}

	ips := make([]string, 0, len(g.IPs))
	seenIP := map[string]bool{}
	for _, raw := range g.IPs {
		val, err := validateIPRule(raw)
		if err != nil {
			return RoutingGroup{}, fmt.Errorf("%s: %w", label, err)
		}
		if val == "" || seenIP[val] {
			continue
		}
		seenIP[val] = true
		ips = append(ips, val)
	}

	var groups []RoutingNamedGroup
	groupIdx := map[string]int{}
	for _, sub := range g.Groups {
		name := strings.TrimSpace(sub.Name)
		if name == "" {
			// Fold unnamed subgroup entries into top-level domains/IPs
			for _, raw := range sub.Domains {
				val, err := validateDomainRule(raw)
				if err != nil {
					return RoutingGroup{}, fmt.Errorf("%s: %w", label, err)
				}
				if val != "" && !seenDom[val] {
					seenDom[val] = true
					domains = append(domains, val)
				}
			}
			for _, raw := range sub.IPs {
				val, err := validateIPRule(raw)
				if err != nil {
					return RoutingGroup{}, fmt.Errorf("%s: %w", label, err)
				}
				if val != "" && !seenIP[val] {
					seenIP[val] = true
					ips = append(ips, val)
				}
			}
			continue
		}

		key := strings.ToLower(name)
		idx, exists := groupIdx[key]
		if !exists {
			idx = len(groups)
			groupIdx[key] = idx
			groups = append(groups, RoutingNamedGroup{
				Name:    name,
				Domains: []string{},
				IPs:     []string{},
			})
		}

		subSeenDom := map[string]bool{}
		for _, d := range groups[idx].Domains {
			subSeenDom[d] = true
		}
		for _, raw := range sub.Domains {
			val, err := validateDomainRule(raw)
			if err != nil {
				return RoutingGroup{}, fmt.Errorf("%s (%s): %w", label, name, err)
			}
			if val == "" || subSeenDom[val] {
				continue
			}
			subSeenDom[val] = true
			groups[idx].Domains = append(groups[idx].Domains, val)
		}

		subSeenIP := map[string]bool{}
		for _, ip := range groups[idx].IPs {
			subSeenIP[ip] = true
		}
		for _, raw := range sub.IPs {
			val, err := validateIPRule(raw)
			if err != nil {
				return RoutingGroup{}, fmt.Errorf("%s (%s): %w", label, name, err)
			}
			if val == "" || subSeenIP[val] {
				continue
			}
			subSeenIP[val] = true
			groups[idx].IPs = append(groups[idx].IPs, val)
		}
	}

	return RoutingGroup{Domains: domains, IPs: ips, Groups: groups}, nil
}

var extGeoRe = regexp.MustCompile(`^ext:[A-Za-z0-9._-]+:[A-Za-z0-9_@!-]+$`)
var geoTagRe = regexp.MustCompile(`^[A-Za-z0-9_@!-]+$`)

func validateDomainRule(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", nil
	}

	switch {
	case strings.HasPrefix(s, "regexp:"):
		expr := strings.TrimPrefix(s, "regexp:")
		if expr == "" {
			return "", fmt.Errorf("пустое регулярное выражение %q", s)
		}
		if _, err := regexp.Compile(expr); err != nil {
			return "", fmt.Errorf("некорректный regexp %q: %w", expr, err)
		}
		return s, nil

	case strings.HasPrefix(s, "full:"):
		d := cleanHost(strings.TrimPrefix(s, "full:"))
		if d == "" || strings.ContainsAny(d, " \t\n") {
			return "", fmt.Errorf("некорректный домен %q", s)
		}
		return "full:" + d, nil

	case strings.HasPrefix(s, "domain:"):
		d := cleanHost(strings.TrimPrefix(s, "domain:"))
		if d == "" || strings.ContainsAny(d, " \t\n") {
			return "", fmt.Errorf("некорректный домен %q", s)
		}
		return "domain:" + d, nil

	case strings.HasPrefix(s, "keyword:"):
		kw := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(s, "keyword:")))
		if kw == "" || strings.ContainsAny(kw, " \t\n") {
			return "", fmt.Errorf("некорректное ключевое слово %q", s)
		}
		return "keyword:" + kw, nil

	case strings.HasPrefix(s, "geosite:"):
		tag := strings.TrimPrefix(s, "geosite:")
		if !geoTagRe.MatchString(tag) {
			return "", fmt.Errorf("некорректный тег geosite %q", s)
		}
		return s, nil

	case strings.HasPrefix(s, "ext:"):
		if !extGeoRe.MatchString(s) {
			return "", fmt.Errorf("некорректное правило геобазы %q (ожидается ext:file.dat:tag)", s)
		}
		return s, nil

	default:
		d := cleanHost(s)
		if d == "" || strings.ContainsAny(d, " \t\n") {
			return "", fmt.Errorf("некорректное доменное правило %q", s)
		}
		return "domain:" + d, nil
	}
}

func cleanHost(s string) string {
	d := strings.ToLower(strings.TrimSpace(s))
	if i := strings.Index(d, "://"); i >= 0 {
		d = d[i+3:]
	}
	d = strings.TrimPrefix(d, "*.")
	if i := strings.IndexAny(d, "/?#"); i >= 0 {
		d = d[:i]
	}
	if i := strings.LastIndex(d, ":"); i >= 0 {
		d = d[:i]
	}
	return strings.TrimSuffix(d, ".")
}

func validateIPRule(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", nil
	}
	switch {
	case strings.HasPrefix(s, "geoip:"):
		tag := strings.TrimPrefix(s, "geoip:")
		if !geoTagRe.MatchString(tag) {
			return "", fmt.Errorf("некорректный тег geoip %q", s)
		}
		return s, nil
	case strings.HasPrefix(s, "ext:"):
		if !extGeoRe.MatchString(s) {
			return "", fmt.Errorf("некорректное правило геобазы %q (ожидается ext:file.dat:tag)", s)
		}
		return s, nil
	default:
		if _, network, err := net.ParseCIDR(s); err == nil {
			return network.String(), nil
		}
		if ip := net.ParseIP(s); ip != nil {
			return ip.String(), nil
		}
		return "", fmt.Errorf("%q не похоже на IP, CIDR или geoip", s)
	}
}

func isCustomRoutingRule(rule map[string]interface{}) bool {
	tag, _ := rule["ruleTag"].(string)
	return strings.HasPrefix(tag, customRouteTagPrefix)
}

func isForceProxyRule(rule map[string]interface{}) bool {
	tags := stringsOf(rule["inboundTag"])
	if len(tags) == 0 {
		return false
	}
	for _, t := range tags {
		if !strings.HasPrefix(t, "force-proxy") {
			return false
		}
	}
	return true
}

func isLocalDirectRule(rule map[string]interface{}) bool {
	if tag, _ := rule["outboundTag"].(string); tag != "direct" {
		return false
	}
	ips := stringsOf(rule["ip"])
	for _, ip := range ips {
		if ip == "10.0.0.0/8" || ip == "192.168.0.0/16" || ip == "127.0.0.0/8" || ip == "geoip:private" {
			return true
		}
	}
	return false
}

// ApplyCustomRouting writes the user's direct/proxy/block rules into Xray's routing
// file right after probe, site, force-proxy, and LAN-direct rules (so they take
// precedence over default RU/BY rules without breaking LAN access), then validates
// with `xkeen -xtest`. Returns changed=true when the routing file actually changed.
func ApplyCustomRouting(rt Runtime, top Topology, cfg CustomRouting) (changed bool, err error) {
	if rt.Core != CoreXray {
		return false, fmt.Errorf("маршрутизация из панели работает только с ядром xray")
	}

	targetKey, targetVal, ok := probeTarget(top)
	if !ok {
		return false, fmt.Errorf("в конфиге Xray нет прокси-outbound — сначала добавьте подписку")
	}

	routingFileMu.Lock()
	defer routingFileMu.Unlock()

	doc, err := findRoutingDoc(rt, ruleTargets(targetKey, targetVal))
	if err != nil {
		return false, err
	}

	changed = applyCustomRoutingToDoc(doc, cfg, targetKey, targetVal)
	if !changed {
		return false, nil
	}

	if err := applyConfigs(rt, map[string]map[string]interface{}{doc.path: doc.config}); err != nil {
		return false, err
	}
	return true, nil
}

func applyCustomRoutingToDoc(doc *routingDoc, cfg CustomRouting, proxyKey, proxyTarget string) bool {
	before := normalizeJSON(doc.config)
	routing := doc.routing

	inboundTags := clientInbounds(routing, proxyKey, proxyTarget)

	// Strip previous panel-route-* rules first
	var remaining []interface{}
	for _, raw := range asSlice(routing["rules"]) {
		if rule, ok := raw.(map[string]interface{}); ok && isCustomRoutingRule(rule) {
			continue
		}
		remaining = append(remaining, raw)
	}

	// Insert right after probe, site, force-proxy, and any LAN-direct rule so custom
	// rules can never accidentally override LAN/router access even if a manual rule
	// sits between siteRules and directNetworks.
	insertAt := 0
	for i, raw := range remaining {
		rule, ok := raw.(map[string]interface{})
		if !ok {
			continue
		}
		if isLocalDirectRule(rule) {
			insertAt = i + 1
			continue
		}
		if i == insertAt && (isProbeRule(rule) || isSiteRule(rule) || isForceProxyRule(rule)) {
			insertAt = i + 1
		}
	}

	custom := buildCustomRules(cfg, inboundTags, proxyKey, proxyTarget)

	rules := make([]interface{}, 0, len(remaining)+len(custom))
	rules = append(rules, remaining[:insertAt]...)
	rules = append(rules, custom...)
	rules = append(rules, remaining[insertAt:]...)
	routing["rules"] = rules
	if cfg.DomainStrategy != "" {
		routing["domainStrategy"] = cfg.DomainStrategy
	}
	doc.config["routing"] = routing

	return !sameJSON(before.(map[string]interface{}), doc.config)
}

func clientInbounds(routing map[string]interface{}, proxyKey, proxyTarget string) []interface{} {
	matchers := []string{"domain", "ip", "port", "sourcePort", "source", "protocol", "user", "attrs"}
rules:
	for _, raw := range asSlice(routing["rules"]) {
		rule, ok := raw.(map[string]interface{})
		if !ok || isProbeRule(rule) || isForceProxyRule(rule) {
			continue
		}
		if tag, _ := rule[proxyKey].(string); tag != proxyTarget {
			continue
		}
		for _, key := range matchers {
			if _, present := rule[key]; present {
				continue rules
			}
		}
		tags := asSlice(rule["inboundTag"])
		if len(tags) > 0 {
			out := make([]interface{}, len(tags))
			copy(out, tags)
			return out
		}
	}
	// Fallback: borrow inboundTag from local LAN direct rule if catch-all had none
	for _, raw := range asSlice(routing["rules"]) {
		if rule, ok := raw.(map[string]interface{}); ok && isLocalDirectRule(rule) {
			if tags := asSlice(rule["inboundTag"]); len(tags) > 0 {
				out := make([]interface{}, len(tags))
				copy(out, tags)
				return out
			}
		}
	}
	return nil
}

func buildCustomRules(cfg CustomRouting, inboundTags []interface{}, proxyKey, proxyTarget string) []interface{} {
	var out []interface{}
	order := normalizeRouteOrder(cfg.Order)

	makeRule := func(action, kind string, field string, values []string) map[string]interface{} {
		items := make([]interface{}, len(values))
		for i, v := range values {
			items[i] = v
		}
		r := map[string]interface{}{
			"type":    "field",
			"ruleTag": customRouteTagPrefix + action + "-" + kind,
			field:     items,
		}
		if len(inboundTags) > 0 {
			copied := make([]interface{}, len(inboundTags))
			copy(copied, inboundTags)
			r["inboundTag"] = copied
		}
		switch action {
		case RouteBlock:
			r["outboundTag"] = "block"
		case RouteDirect:
			r["outboundTag"] = "direct"
		case RouteProxy:
			r[proxyKey] = proxyTarget
		}
		return r
	}

	if cfg.BlockQUIC {
		quicRule := map[string]interface{}{
			"type":        "field",
			"ruleTag":     customRouteTagPrefix + "block-quic",
			"network":     "udp",
			"port":        "443",
			"outboundTag": "block",
		}
		if len(inboundTags) > 0 {
			copied := make([]interface{}, len(inboundTags))
			copy(copied, inboundTags)
			quicRule["inboundTag"] = copied
		}
		out = append(out, quicRule)
	}

	if cfg.DirectBittorrent {
		btRule := map[string]interface{}{
			"type":        "field",
			"ruleTag":     customRouteTagPrefix + "direct-bittorrent",
			"protocol":    []interface{}{"bittorrent"},
			"outboundTag": "direct",
		}
		if len(inboundTags) > 0 {
			copied := make([]interface{}, len(inboundTags))
			copy(copied, inboundTags)
			btRule["inboundTag"] = copied
		}
		out = append(out, btRule)
	}

	for _, action := range order {
		g := cfg.group(action)
		if domains := g.allDomains(); len(domains) > 0 {
			out = append(out, makeRule(action, "domain", "domain", domains))
		}
		if ips := g.allIPs(); len(ips) > 0 {
			out = append(out, makeRule(action, "ip", "ip", ips))
		}
	}
	return out
}

// ExternalRoutingRule represents a read-only routing rule present in 05_routing.json
// that is not managed by the panel's own "Маршруты" editor (e.g. manual rules,
// rules from another panel, Sites tab rules, local networks, or default RU/BY rules).
type ExternalRoutingRule struct {
	Index       int      `json:"index"`
	Action      string   `json:"action"` // "direct" | "proxy" | "block"
	Target      string   `json:"target"`
	Kind        string   `json:"kind"` // "site" | "local" | "force_proxy" | "default" | "external"
	Label       string   `json:"label"`
	Importable  bool     `json:"importable,omitempty"`
	RuleTag     string   `json:"rule_tag,omitempty"`
	Domains     []string `json:"domains,omitempty"`
	IPs         []string `json:"ips,omitempty"`
	Network     string   `json:"network,omitempty"`
	Port        string   `json:"port,omitempty"`
	Protocol    []string `json:"protocol,omitempty"`
	InboundTags []string `json:"inbound_tags,omitempty"`
}

// isDefaultRURule returns true if every domain/ip in the rule belongs to the
// standard baseline RU/BY direct ruleset that should stay untouched in 05_routing.json.
func isDefaultRURule(rule map[string]interface{}) bool {
	if tag, _ := rule["outboundTag"].(string); !strings.EqualFold(tag, "direct") {
		return false
	}
	domains := stringsOf(rule["domain"])
	ips := stringsOf(rule["ip"])
	if len(domains) == 0 && len(ips) == 0 {
		return false
	}
	baseDomains := map[string]bool{
		"domain:ru":                        true,
		"domain:su":                        true,
		"domain:xn--p1ai":                  true,
		"domain:by":                        true,
		"geosite:category-ru":              true,
		"ext:geosite_v2fly.dat:category-ru": true,
		"ext:geosite_v2fly.dat:ru":         true,
	}
	baseIPs := map[string]bool{
		"geoip:ru":                   true,
		"geoip:by":                   true,
		"geoip:private":              true,
		"ext:geoip_v2fly.dat:ru":     true,
		"ext:geoip_v2fly.dat:by":     true,
		"ext:geoip_v2fly.dat:private": true,
	}
	for _, d := range domains {
		if !baseDomains[strings.ToLower(strings.TrimSpace(d))] {
			return false
		}
	}
	for _, ip := range ips {
		if !baseIPs[strings.ToLower(strings.TrimSpace(ip))] {
			return false
		}
	}
	return true
}

// isAdoptableExternalRule reports whether a raw rule from 05_routing.json can be
// safely migrated into the panel's CustomRouting without losing Xray semantics.
func isAdoptableExternalRule(rule map[string]interface{}) bool {
	if isProbeRule(rule) || isCustomRoutingRule(rule) || isSiteRule(rule) || isForceProxyRule(rule) || isLocalDirectRule(rule) || isCatchAllRule(rule) || isDefaultRURule(rule) {
		return false
	}
	outbound, _ := rule["outboundTag"].(string)
	balancer, _ := rule["balancerTag"].(string)
	if outbound == "" && balancer == "" {
		return false
	}
	for _, forbidden := range []string{"port", "sourcePort", "source", "network", "protocol", "user", "attrs"} {
		if v, present := rule[forbidden]; present && v != nil {
			if s, ok := v.(string); ok && s == "" {
				continue
			}
			if sl := asSlice(v); sl != nil && len(sl) == 0 {
				continue
			}
			return false
		}
	}
	domains := stringsOf(rule["domain"])
	ips := stringsOf(rule["ip"])
	// Xray combines domain + ip in one rule with logical AND; only migrate pure domain or pure IP rules
	if (len(domains) > 0 && len(ips) > 0) || (len(domains) == 0 && len(ips) == 0) {
		return false
	}
	return true
}

func ruleActionAndTarget(rule map[string]interface{}) (action, target string) {
	outbound, _ := rule["outboundTag"].(string)
	balancer, _ := rule["balancerTag"].(string)
	action = RouteProxy
	target = outbound
	if balancer != "" {
		action = RouteProxy
		target = balancer + " (пул)"
	} else {
		switch strings.ToLower(outbound) {
		case "direct", "freedom":
			action = RouteDirect
		case "block", "blackhole":
			action = RouteBlock
		default:
			action = RouteProxy
		}
	}
	return action, target
}

// AdoptExternalRule moves a single adoptable manual/third-party rule from 05_routing.json
// into the panel's CustomRouting (under groupName, default "Из 05_routing.json"), removes
// the original entry from 05_routing.json, validates via xkeen -xtest, and persists store.
func AdoptExternalRule(rt Runtime, top Topology, store *RoutingStore, ruleIndex int, groupName string) (CustomRouting, bool, error) {
	if rt.Core != CoreXray {
		return CustomRouting{}, false, fmt.Errorf("маршрутизация из панели работает только с ядром xray")
	}
	targetKey, targetVal, ok := probeTarget(top)
	if !ok {
		return CustomRouting{}, false, fmt.Errorf("в конфиге Xray нет прокси-outbound — сначала добавьте подписку")
	}

	routingFileMu.Lock()
	defer routingFileMu.Unlock()

	doc, err := findRoutingDoc(rt, ruleTargets(targetKey, targetVal))
	if err != nil {
		return CustomRouting{}, false, err
	}

	rawRules := asSlice(doc.routing["rules"])
	if ruleIndex < 1 || ruleIndex > len(rawRules) {
		return CustomRouting{}, false, fmt.Errorf("правило #%d не найдено в %s", ruleIndex, filepath.Base(doc.path))
	}
	rule, ok := rawRules[ruleIndex-1].(map[string]interface{})
	if !ok || !isAdoptableExternalRule(rule) {
		return CustomRouting{}, false, fmt.Errorf("правило #%d нельзя автоматически перенести (системное или со сложными условиями)", ruleIndex)
	}

	action, _ := ruleActionAndTarget(rule)
	domains := stringsOf(rule["domain"])
	ips := stringsOf(rule["ip"])

	name := strings.TrimSpace(groupName)
	if name == "" {
		name = "Из 05_routing.json"
	}

	next := store.Get()
	if next.DomainStrategy == "" {
		if rawStrat, _ := doc.routing["domainStrategy"].(string); rawStrat != "" {
			if normStrat, err := normalizeDomainStrategy(rawStrat); err == nil && normStrat != "" {
				next.DomainStrategy = normStrat
			}
		}
	}

	appendToAction := func(g *RoutingGroup) {
		g.Groups = append(g.Groups, RoutingNamedGroup{
			Name:    name,
			Domains: domains,
			IPs:     ips,
		})
	}
	switch action {
	case RouteBlock:
		appendToAction(&next.Block)
	case RouteDirect:
		appendToAction(&next.Direct)
	default:
		appendToAction(&next.Proxy)
	}

	norm, err := NormalizeCustomRouting(next)
	if err != nil {
		return CustomRouting{}, false, err
	}

	// Remove the adopted external rule from the document before re-applying panel rules
	trimmed := make([]interface{}, 0, len(rawRules)-1)
	trimmed = append(trimmed, rawRules[:ruleIndex-1]...)
	trimmed = append(trimmed, rawRules[ruleIndex:]...)
	doc.routing["rules"] = trimmed

	applyCustomRoutingToDoc(doc, norm, targetKey, targetVal)

	if err := applyConfigs(rt, map[string]map[string]interface{}{doc.path: doc.config}); err != nil {
		return CustomRouting{}, false, err
	}
	if err := store.Set(norm); err != nil {
		return CustomRouting{}, false, err
	}
	return norm, true, nil
}

// ExternalRoutingRules reads non-panel routing rules from Xray's active routing file
// so the user can see manual or third-party rules alongside their panel rules.
func ExternalRoutingRules(rt Runtime, top Topology) []ExternalRoutingRule {
	if rt.Core != CoreXray {
		return []ExternalRoutingRule{}
	}
	targetKey, targetVal, ok := probeTarget(top)
	if !ok {
		return []ExternalRoutingRule{}
	}
	routingFileMu.Lock()
	doc, err := findRoutingDoc(rt, ruleTargets(targetKey, targetVal))
	routingFileMu.Unlock()
	if err != nil {
		return []ExternalRoutingRule{}
	}
	return extractExternalRules(asSlice(doc.routing["rules"]))
}

func extractExternalRules(rawRules []interface{}) []ExternalRoutingRule {
	out := make([]ExternalRoutingRule, 0)
	for i, raw := range rawRules {
		rule, ok := raw.(map[string]interface{})
		if !ok || isProbeRule(rule) || isCustomRoutingRule(rule) {
			continue
		}

		outbound, _ := rule["outboundTag"].(string)
		balancer, _ := rule["balancerTag"].(string)
		ruleTag, _ := rule["ruleTag"].(string)
		if outbound == "" && balancer == "" {
			continue
		}

		action, target := ruleActionAndTarget(rule)

		kind := "external"
		label := "Внешнее / ручное правило"
		switch {
		case isSiteRule(rule):
			kind = "site"
			if isForceProxyRule(rule) {
				label = "Вкладка «Сайты» (force-proxy)"
			} else {
				label = "Вкладка «Сайты»"
			}
		case isForceProxyRule(rule):
			kind = "force_proxy"
			label = "Политика force-proxy"
		case isLocalDirectRule(rule):
			kind = "local"
			label = "Локальные сети роутера"
		case isCatchAllRule(rule):
			kind = "default"
			label = "По умолчанию (весь остальной трафик)"
		case isDefaultRURule(rule):
			kind = "external"
			label = "Базовое правило RU/BY"
		}

		netStr, _ := rule["network"].(string)
		portStr := ""
		if p, ok := rule["port"].(string); ok {
			portStr = p
		} else if pf, ok := rule["port"].(float64); ok {
			portStr = fmt.Sprintf("%.0f", pf)
		}

		out = append(out, ExternalRoutingRule{
			Index:       i + 1,
			Action:      action,
			Target:      target,
			Kind:        kind,
			Label:       label,
			Importable:  isAdoptableExternalRule(rule),
			RuleTag:     ruleTag,
			Domains:     stringsOf(rule["domain"]),
			IPs:         stringsOf(rule["ip"]),
			Network:     netStr,
			Port:        portStr,
			Protocol:    stringsOf(rule["protocol"]),
			InboundTags: stringsOf(rule["inboundTag"]),
		})
	}
	return out
}

// GeoDatFiles lists non-empty .dat files in Xray's dat directory so the UI can show
// available geosite/geoip files for `ext:<file>:<tag>` rules.
func GeoDatFiles(rt Runtime) []string {
	if rt.XrayConfDir == "" {
		return []string{}
	}
	dir := filepath.Join(filepath.Dir(rt.XrayConfDir), "dat")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return []string{}
	}
	files := []string{}
	for _, e := range entries {
		if e.IsDir() || filepath.Ext(e.Name()) != ".dat" {
			continue
		}
		if info, err := e.Info(); err == nil && info.Size() >= 1024 {
			files = append(files, e.Name())
		}
	}
	sort.Strings(files)
	return files
}
