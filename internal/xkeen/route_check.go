package xkeen

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// RouteCheckMatch describes the single routing rule that matched a query.
type RouteCheckMatch struct {
	Action      string `json:"action"` // "direct" | "proxy" | "block"
	Target      string `json:"target"`
	Source      string `json:"source"` // "xkeen_exclude" | "site" | "custom" | "local" | "xray_rule" | "default"
	SourceLabel string `json:"source_label"`
	RuleTag     string `json:"rule_tag,omitempty"`
	RuleIndex   int    `json:"rule_index,omitempty"`
	MatchedExpr string `json:"matched_expr,omitempty"`
	MatchedItem string `json:"matched_item,omitempty"`
}

// RouteCheckIPResult shows how one resolved IP address of a domain would be routed.
type RouteCheckIPResult struct {
	IP    string          `json:"ip"`
	Match RouteCheckMatch `json:"match"`
}

// RouteCheckNameResult shows a related hostname discovered via CNAME (for domains) or PTR (for IPs).
type RouteCheckNameResult struct {
	Name  string          `json:"name"`
	Kind  string          `json:"kind"` // "cname" | "ptr"
	Match RouteCheckMatch `json:"match"`
}

// RouteCheckResult is the complete routing simulation report returned by POST /api/routing/check.
type RouteCheckResult struct {
	Query          string                 `json:"query"`
	Kind           string                 `json:"kind"` // "domain" | "ip" | "cidr"
	DomainStrategy string                 `json:"domain_strategy"`
	SimulatedDraft bool                   `json:"simulated_draft"`
	Verdict        RouteCheckMatch        `json:"verdict"`
	ResolvedIPs    []RouteCheckIPResult   `json:"resolved_ips,omitempty"`
	ResolvedNames  []RouteCheckNameResult `json:"resolved_names,omitempty"`
	DNSNote        string                 `json:"dns_note,omitempty"`
	Warnings       []string               `json:"warnings,omitempty"`
}

// CheckRoute simulates how XKeen (ip_exclude.lst) and Xray (05_routing.json +
// geosite/geoip .dat files) route the given domain, URL, IP, or CIDR.
// When draft != nil, the unsaved CustomRouting is overlaid in memory without touching disk.
func CheckRoute(ctx context.Context, rt Runtime, top Topology, rawQuery string, draft *CustomRouting) (*RouteCheckResult, error) {
	query, kind, queryIP, queryNet, err := parseRouteQuery(rawQuery)
	if err != nil {
		return nil, err
	}

	proxyKey, proxyTarget, ok := probeTarget(top)
	if !ok {
		return nil, fmt.Errorf("в конфиге Xray нет прокси-outbound — сначала добавьте подписку")
	}

	routingFileMu.Lock()
	doc, err := findRoutingDoc(rt, ruleTargets(proxyKey, proxyTarget))
	routingFileMu.Unlock()
	if err != nil {
		return nil, err
	}

	// Clone config in memory so draft simulation never mutates anything shared
	clonedCfg, err := deepCopyMap(doc.config)
	if err != nil {
		return nil, err
	}
	routing, ok := clonedCfg["routing"].(map[string]interface{})
	if !ok {
		return nil, fmt.Errorf("в %s нет секции routing", doc.path)
	}
	simDoc := &routingDoc{path: doc.path, config: clonedCfg, routing: routing}

	simulatedDraft := false
	if draft != nil {
		norm, err := NormalizeCustomRouting(*draft)
		if err != nil {
			return nil, err
		}
		applyCustomRoutingToDoc(simDoc, norm, proxyKey, proxyTarget)
		simulatedDraft = true
	}

	strategy, _ := simDoc.routing["domainStrategy"].(string)
	if strategy == "" {
		strategy = "AsIs"
	}

	datDir := ""
	if rt.XrayConfDir != "" {
		datDir = filepath.Join(filepath.Dir(rt.XrayConfDir), "dat")
	}

	ipExcludes := loadXKeenIPExcludes(rt)
	defaultOutbound := defaultOutboundTag(rt, top, proxyTarget)
	eval := &routeEvaluator{
		rules:           asSlice(simDoc.routing["rules"]),
		datDir:          datDir,
		ipExcludes:      ipExcludes,
		defaultOutbound: defaultOutbound,
		warningsSet:     map[string]bool{},
	}

	res := &RouteCheckResult{
		Query:          query,
		Kind:           kind,
		DomainStrategy: strategy,
		SimulatedDraft: simulatedDraft,
	}

	if kind == "ip" || kind == "cidr" {
		match, matchedCIDR := eval.evalIP(queryIP)
		if kind == "cidr" && queryNet != nil && matchedCIDR != nil {
			qOnes, _ := queryNet.Mask.Size()
			mOnes, _ := matchedCIDR.Mask.Size()
			if mOnes > qOnes {
				eval.addWarning(fmt.Sprintf("Правило (%s) покрывает только часть проверяемой подсети %s", matchedCIDR.String(), query))
			}
		}
		if kind == "ip" && queryIP != nil {
			for _, ptr := range lookupPTRNames(ctx, queryIP.String()) {
				res.ResolvedNames = append(res.ResolvedNames, RouteCheckNameResult{
					Name:  ptr,
					Kind:  "ptr",
					Match: eval.evalDomain(ptr, strategy, []net.IP{queryIP}),
				})
			}
		}
		res.Verdict = match
		res.Warnings = eval.warnings
		return res, nil
	}

	// Domain query: resolve DNS on the router (best-effort) so we can check
	// XKeen ip_exclude.lst, IPOnDemand/IPIfNonMatch, CNAMEs, and warn on domain/IP divergence.
	ips, dnsErr := lookupDomainIPs(ctx, query)
	if dnsErr != nil {
		res.DNSNote = "DNS не резолвится на роутере — проверены только доменные правила"
	}
	if cname := lookupCNAME(ctx, query); cname != "" {
		res.ResolvedNames = append(res.ResolvedNames, RouteCheckNameResult{
			Name:  cname,
			Kind:  "cname",
			Match: eval.evalDomain(cname, strategy, ips),
		})
	}

	var ipResults []RouteCheckIPResult
	allExcludedByXKeen := len(ips) > 0
	anyExcludedByXKeen := false
	for _, ip := range ips {
		m, _ := eval.evalIP(ip)
		ipResults = append(ipResults, RouteCheckIPResult{IP: ip.String(), Match: m})
		if m.Source == "xkeen_exclude" {
			anyExcludedByXKeen = true
		} else {
			allExcludedByXKeen = false
		}
	}
	res.ResolvedIPs = ipResults

	if allExcludedByXKeen && len(ipResults) > 0 {
		// iptables ip_exclude.lst intercepts before Xray ever sees the packet
		res.Verdict = ipResults[0].Match
		res.Warnings = eval.warnings
		return res, nil
	}
	if anyExcludedByXKeen {
		eval.addWarning("Часть IP-адресов домена попадает в ip_exclude.lst (XKeen) и пойдёт напрямую мимо Xray")
	}

	res.Verdict = eval.evalDomain(query, strategy, ips)

	// Warn when domain verdict differs from how the resolved IP(s) would be routed
	if len(ipResults) > 0 {
		for _, ipr := range ipResults {
			if ipr.Match.Source == "xkeen_exclude" {
				continue
			}
			if ipr.Match.Action != res.Verdict.Action {
				if strings.EqualFold(strategy, "AsIs") {
					eval.addWarning(fmt.Sprintf(
						"Для HTTPS/HTTP (SNI) домен пойдёт через %s, но при стратегии AsIs его IP (%s) попадает в %s (%s) — трафик без SNI пойдёт туда",
						actionLabel(res.Verdict.Action), ipr.IP, actionLabel(ipr.Match.Action), ipr.Match.SourceLabel,
					))
				} else {
					eval.addWarning(fmt.Sprintf(
						"Домен и IP (%s) дают разные политики: %s vs %s (%s)",
						ipr.IP, actionLabel(res.Verdict.Action), actionLabel(ipr.Match.Action), ipr.Match.SourceLabel,
					))
				}
				break
			}
		}
	}

	res.Warnings = eval.warnings
	return res, nil
}

func actionLabel(a string) string {
	switch a {
	case RouteDirect:
		return "Direct"
	case RouteBlock:
		return "Block"
	default:
		return "Proxy"
	}
}

func parseRouteQuery(raw string) (normalized, kind string, ip net.IP, cidr *net.IPNet, err error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", "", nil, nil, fmt.Errorf("введите домен, URL, IP или CIDR")
	}

	// Strip optional scheme / path if user pasted a full URL
	if strings.Contains(s, "://") {
		s = cleanHost(s)
	}

	// Strip brackets around IPv6 like [2001:db8::1]
	if strings.HasPrefix(s, "[") {
		if end := strings.IndexByte(s, ']'); end > 1 {
			s = s[1:end]
		}
	}

	// CIDR
	if strings.Contains(s, "/") {
		if parsedIP, parsedNet, cErr := net.ParseCIDR(s); cErr == nil {
			return parsedNet.String(), "cidr", parsedIP, parsedNet, nil
		}
		// Might have been a domain/path without scheme, e.g. "example.com/page"
		s = cleanHost(s)
	}

	// Bare IP (IPv4 or IPv6)
	if parsedIP := net.ParseIP(s); parsedIP != nil {
		return parsedIP.String(), "ip", parsedIP, nil, nil
	}

	// IP with port, e.g. 1.2.3.4:443
	if host, _, splitErr := net.SplitHostPort(s); splitErr == nil {
		if parsedIP := net.ParseIP(host); parsedIP != nil {
			return parsedIP.String(), "ip", parsedIP, nil, nil
		}
		s = host
	}

	// Domain (strip leading prefixes if user copied from rule list)
	for _, p := range []string{"domain:", "full:", "keyword:"} {
		s = strings.TrimPrefix(s, p)
	}
	host := cleanHost(s)
	if host == "" || strings.ContainsAny(host, " \t\n\r") {
		return "", "", nil, nil, fmt.Errorf("некорректный адрес %q", raw)
	}
	return host, "domain", nil, nil, nil
}

func lookupDomainIPs(ctx context.Context, domain string) ([]net.IP, error) {
	addrs, err := net.DefaultResolver.LookupIPAddr(ctx, domain)
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	out := make([]net.IP, 0, len(addrs))
	for _, a := range addrs {
		key := a.IP.String()
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, a.IP)
		if len(out) >= 6 {
			break
		}
	}
	return out, nil
}

func lookupCNAME(ctx context.Context, domain string) string {
	cname, err := net.DefaultResolver.LookupCNAME(ctx, domain)
	if err != nil {
		return ""
	}
	cname = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(cname), "."))
	if cname == "" || strings.EqualFold(cname, domain) {
		return ""
	}
	return cname
}

func lookupPTRNames(ctx context.Context, ip string) []string {
	names, err := net.DefaultResolver.LookupAddr(ctx, ip)
	if err != nil {
		return nil
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(names))
	for _, raw := range names {
		name := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(raw), "."))
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		out = append(out, name)
		if len(out) >= 5 {
			break
		}
	}
	return out
}

type excludedIPRange struct {
	raw  string
	ip   net.IP
	cidr *net.IPNet
}

func loadXKeenIPExcludes(rt Runtime) []excludedIPRange {
	if rt.XkeenJSON == "" {
		return nil
	}
	path, _, err := ListPath(rt, "ip_exclude")
	if err != nil {
		return nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var out []excludedIPRange
	for _, line := range strings.Split(string(data), "\n") {
		if idx := strings.IndexByte(line, '#'); idx >= 0 {
			line = line[:idx]
		}
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if _, n, err := net.ParseCIDR(line); err == nil {
			out = append(out, excludedIPRange{raw: line, cidr: n})
			continue
		}
		if ip := net.ParseIP(line); ip != nil {
			out = append(out, excludedIPRange{raw: line, ip: ip})
		}
	}
	return out
}

func defaultOutboundTag(rt Runtime, top Topology, proxyTarget string) string {
	for _, path := range ConfigFiles(rt) {
		var cfg map[string]interface{}
		if err := ReadJSONC(path, &cfg); err != nil {
			continue
		}
		for _, raw := range asSlice(cfg["outbounds"]) {
			if ob, ok := raw.(map[string]interface{}); ok {
				if tag, _ := ob["tag"].(string); tag != "" {
					return tag
				}
			}
		}
	}
	if top.Mode == TopologyPool {
		return top.BalancerTag
	}
	return proxyTarget
}

type routeEvaluator struct {
	rules           []interface{}
	datDir          string
	ipExcludes      []excludedIPRange
	defaultOutbound string
	warnings        []string
	warningsSet     map[string]bool
}

func (e *routeEvaluator) addWarning(msg string) {
	if !e.warningsSet[msg] {
		e.warningsSet[msg] = true
		e.warnings = append(e.warnings, msg)
	}
}

func (e *routeEvaluator) matchXKeenExclude(ip net.IP) (RouteCheckMatch, *net.IPNet, bool) {
	for _, ex := range e.ipExcludes {
		if ex.cidr != nil && ex.cidr.Contains(ip) {
			return RouteCheckMatch{
				Action:      RouteDirect,
				Target:      "direct (iptables)",
				Source:      "xkeen_exclude",
				SourceLabel: "Исключения XKeen (ip_exclude.lst)",
				MatchedExpr: ex.raw,
			}, ex.cidr, true
		}
		if ex.ip != nil && ex.ip.Equal(ip) {
			return RouteCheckMatch{
				Action:      RouteDirect,
				Target:      "direct (iptables)",
				Source:      "xkeen_exclude",
				SourceLabel: "Исключения XKeen (ip_exclude.lst)",
				MatchedExpr: ex.raw,
			}, nil, true
		}
	}
	return RouteCheckMatch{}, nil, false
}

func (e *routeEvaluator) evalIP(ip net.IP) (RouteCheckMatch, *net.IPNet) {
	if m, cidr, ok := e.matchXKeenExclude(ip); ok {
		return m, cidr
	}

	for idx, raw := range e.rules {
		rule, ok := raw.(map[string]interface{})
		if !ok || !isClientWebRule(rule) {
			continue
		}

		domains := stringsOf(rule["domain"])
		ips := stringsOf(rule["ip"])

		// Rule with domain conditions cannot match a pure IP packet
		if len(domains) > 0 {
			continue
		}

		if len(ips) > 0 {
			if expr, item, matchedCIDR, ok := e.matchIPList(ips, ip); ok {
				return e.buildMatch(rule, idx+1, expr, item), matchedCIDR
			}
			continue
		}

		// Catch-all rule (no domain/ip/port/protocol matchers)
		if isCatchAllRule(rule) {
			return e.buildMatch(rule, idx+1, "", ""), nil
		}
	}

	return e.defaultMatch(), nil
}

func (e *routeEvaluator) evalDomain(domain, strategy string, resolvedIPs []net.IP) RouteCheckMatch {
	if strings.EqualFold(strategy, "IPOnDemand") {
		return e.evalDomainIPOnDemand(domain, resolvedIPs)
	}

	// Pass 1: domain-only pass (both AsIs and IPIfNonMatch start here)
	var catchAll *RouteCheckMatch
	for idx, raw := range e.rules {
		rule, ok := raw.(map[string]interface{})
		if !ok || !isClientWebRule(rule) {
			continue
		}

		domains := stringsOf(rule["domain"])
		ips := stringsOf(rule["ip"])

		if len(domains) > 0 {
			if expr, item, ok := e.matchDomainList(domains, domain); ok {
				if len(ips) == 0 {
					return e.buildMatch(rule, idx+1, expr, item)
				}
				// Rule requires BOTH domain AND ip
				if len(resolvedIPs) > 0 && !strings.EqualFold(strategy, "AsIs") {
					for _, ip := range resolvedIPs {
						if _, _, _, ipOK := e.matchIPList(ips, ip); ipOK {
							return e.buildMatch(rule, idx+1, expr, item)
						}
					}
				}
			}
			continue
		}

		if len(ips) > 0 {
			// Skip IP-only rules in pass 1
			continue
		}

		if isCatchAllRule(rule) {
			m := e.buildMatch(rule, idx+1, "", "")
			if strings.EqualFold(strategy, "AsIs") {
				return m
			}
			// Under IPIfNonMatch, Xray matches an explicit catch-all in pass 1 before resolving IP,
			// EXCEPT when there are IP rules above it — actually in Xray router.go, pass 1 matches
			// catch-all immediately; keep catchAll as fallback after IP pass only if no catch-all matched first?
			// Note: in Xray router.go, pickRouteAsIs checks rules in order and DOES match catch-all if present,
			// so only configs without catch-all (or with IPOnDemand) reach IP rules on pass 2.
			// To be accurate to Xray router.go: return catch-all in pass 1 for IPIfNonMatch too,
			// and let our divergence warning alert the user!
			if catchAll == nil {
				catchAll = &m
			}
			return m
		}
	}

	// Pass 2 for IPIfNonMatch when no explicit catch-all rule matched in pass 1
	if strings.EqualFold(strategy, "IPIfNonMatch") && len(resolvedIPs) > 0 {
		for idx, raw := range e.rules {
			rule, ok := raw.(map[string]interface{})
			if !ok || !isClientWebRule(rule) {
				continue
			}
			if len(stringsOf(rule["domain"])) > 0 {
				continue
			}
			ips := stringsOf(rule["ip"])
			if len(ips) > 0 {
				for _, ip := range resolvedIPs {
					if expr, item, _, ok := e.matchIPList(ips, ip); ok {
						return e.buildMatch(rule, idx+1, expr, item)
					}
				}
			}
		}
	}

	if catchAll != nil {
		return *catchAll
	}
	return e.defaultMatch()
}

func (e *routeEvaluator) evalDomainIPOnDemand(domain string, resolvedIPs []net.IP) RouteCheckMatch {
	for idx, raw := range e.rules {
		rule, ok := raw.(map[string]interface{})
		if !ok || !isClientWebRule(rule) {
			continue
		}

		domains := stringsOf(rule["domain"])
		ips := stringsOf(rule["ip"])

		if len(domains) > 0 && len(ips) > 0 {
			if expr, item, ok := e.matchDomainList(domains, domain); ok {
				for _, ip := range resolvedIPs {
					if _, _, _, ipOK := e.matchIPList(ips, ip); ipOK {
						return e.buildMatch(rule, idx+1, expr, item)
					}
				}
			}
			continue
		}
		if len(domains) > 0 {
			if expr, item, ok := e.matchDomainList(domains, domain); ok {
				return e.buildMatch(rule, idx+1, expr, item)
			}
			continue
		}
		if len(ips) > 0 {
			for _, ip := range resolvedIPs {
				if expr, item, _, ok := e.matchIPList(ips, ip); ok {
					return e.buildMatch(rule, idx+1, expr, item)
				}
			}
			continue
		}
		if isCatchAllRule(rule) {
			return e.buildMatch(rule, idx+1, "", "")
		}
	}
	return e.defaultMatch()
}

func (e *routeEvaluator) matchDomainList(entries []string, domain string) (expr, item string, ok bool) {
	for _, entry := range entries {
		s := strings.TrimSpace(entry)
		if s == "" {
			continue
		}
		switch {
		case strings.HasPrefix(s, "full:"):
			if strings.EqualFold(domain, strings.TrimPrefix(s, "full:")) {
				return s, "", true
			}
		case strings.HasPrefix(s, "domain:"):
			if matchRootDomain(domain, strings.TrimPrefix(s, "domain:")) {
				return s, "", true
			}
		case strings.HasPrefix(s, "keyword:"):
			kw := strings.ToLower(strings.TrimPrefix(s, "keyword:"))
			if kw != "" && strings.Contains(domain, kw) {
				return s, "", true
			}
		case strings.HasPrefix(s, "regexp:"):
			pattern := strings.TrimPrefix(s, "regexp:")
			if re, err := regexp.Compile(pattern); err == nil && re.MatchString(domain) {
				return s, "", true
			}
		case strings.HasPrefix(s, "geosite:") || strings.HasPrefix(s, "ext:"):
			file, code, attrs, valid := parseGeoSpec(s, "geosite:", "geosite.dat")
			if !valid {
				continue
			}
			path := resolveDatPath(e.datDir, file)
			if path == "" {
				e.addWarning(fmt.Sprintf("Файл геобазы %s не найден — правило %s не проверено", file, s))
				continue
			}
			matched, desc, err := matchGeoSiteFile(path, code, attrs, domain)
			if err != nil {
				e.addWarning(fmt.Sprintf("Ошибка чтения %s: %v", file, err))
				continue
			}
			if matched {
				return s, desc, true
			}
		default:
			// Xray treats a bare string in "domain" array as substring (plain/keyword) match
			if strings.Contains(domain, strings.ToLower(s)) {
				return s, "", true
			}
		}
	}
	return "", "", false
}

func (e *routeEvaluator) matchIPList(entries []string, targetIP net.IP) (expr, item string, matchedCIDR *net.IPNet, ok bool) {
	for _, entry := range entries {
		s := strings.TrimSpace(entry)
		if s == "" {
			continue
		}
		if strings.HasPrefix(s, "geoip:") || strings.HasPrefix(s, "ext:") {
			file, code, _, valid := parseGeoSpec(s, "geoip:", "geoip.dat")
			if !valid {
				continue
			}
			path := resolveDatPath(e.datDir, file)
			if path == "" {
				if strings.EqualFold(code, "private") {
					if m, desc := matchPrivateIP(targetIP); m {
						_, parsedNet, _ := net.ParseCIDR(desc)
						return s, desc, parsedNet, true
					}
				} else {
					e.addWarning(fmt.Sprintf("Файл геобазы %s не найден — правило %s не проверено", file, s))
				}
				continue
			}
			matched, desc, err := matchGeoIPFile(path, code, targetIP)
			if err != nil {
				e.addWarning(fmt.Sprintf("Ошибка чтения %s: %v", file, err))
				continue
			}
			if matched {
				_, parsedNet, _ := net.ParseCIDR(desc)
				return s, desc, parsedNet, true
			}
			continue
		}

		if strings.Contains(s, "/") {
			if _, cidr, err := net.ParseCIDR(s); err == nil && cidr.Contains(targetIP) {
				return s, "", cidr, true
			}
			continue
		}
		if ip := net.ParseIP(s); ip != nil && ip.Equal(targetIP) {
			return s, "", nil, true
		}
	}
	return "", "", nil, false
}

func (e *routeEvaluator) buildMatch(rule map[string]interface{}, index int, expr, item string) RouteCheckMatch {
	outbound, _ := rule["outboundTag"].(string)
	balancer, _ := rule["balancerTag"].(string)
	ruleTag, _ := rule["ruleTag"].(string)

	action := RouteProxy
	target := outbound
	if balancer != "" {
		action = RouteProxy
		target = fmt.Sprintf("%s (пул)", balancer)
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

	source := "xray_rule"
	sourceLabel := fmt.Sprintf("Правило #%d в 05_routing.json", index)

	switch {
	case isSiteRule(rule):
		source = "site"
		if ruleTag != "" {
			sourceLabel = fmt.Sprintf("Вкладка «Сайты» (%s)", ruleTag)
		} else {
			sourceLabel = fmt.Sprintf("Вкладка «Сайты» (%s)", target)
		}
	case isCustomRoutingRule(rule):
		source = "custom"
		sourceLabel = "Ваши правила «Маршруты»"
	case isLocalDirectRule(rule):
		source = "local"
		sourceLabel = "Локальные сети роутера"
	case isCatchAllRule(rule):
		source = "default"
		sourceLabel = "Правило по умолчанию (весь остальной трафик)"
	}

	return RouteCheckMatch{
		Action:      action,
		Target:      target,
		Source:      source,
		SourceLabel: sourceLabel,
		RuleTag:     ruleTag,
		RuleIndex:   index,
		MatchedExpr: expr,
		MatchedItem: item,
	}
}

func (e *routeEvaluator) defaultMatch() RouteCheckMatch {
	action := RouteProxy
	switch strings.ToLower(e.defaultOutbound) {
	case "direct", "freedom":
		action = RouteDirect
	case "block", "blackhole":
		action = RouteBlock
	}
	target := e.defaultOutbound
	if target == "" {
		target = "proxy"
	}
	return RouteCheckMatch{
		Action:      action,
		Target:      target,
		Source:      "default",
		SourceLabel: "Первый outbound по умолчанию",
	}
}

// isClientWebRule returns true if a routing rule applies to normal client TCP/HTTPS traffic.
func isClientWebRule(rule map[string]interface{}) bool {
	if isProbeRule(rule) || isForceProxyRule(rule) {
		return false
	}
	// Skip internal-only inboundTag rules (e.g. api, dns-in)
	if inbounds := stringsOf(rule["inboundTag"]); len(inbounds) > 0 {
		hasClient := false
		for _, tag := range inbounds {
			lower := strings.ToLower(tag)
			if lower == "api" || lower == "dns-in" || lower == "panel-probe" || strings.HasPrefix(lower, "force-proxy") {
				continue
			}
			hasClient = true
			break
		}
		if !hasClient {
			return false
		}
	}
	// Skip UDP-only rules (e.g. Block QUIC UDP/443, NTP, DNS)
	if netStr, ok := rule["network"].(string); ok && netStr != "" {
		lower := strings.ToLower(netStr)
		if !strings.Contains(lower, "tcp") {
			return false
		}
	}
	// Skip non-web protocol-only rules (e.g. bittorrent)
	if protos := stringsOf(rule["protocol"]); len(protos) > 0 {
		hasWeb := false
		for _, p := range protos {
			lower := strings.ToLower(p)
			if lower == "http" || lower == "tls" {
				hasWeb = true
				break
			}
		}
		if !hasWeb {
			return false
		}
	}
	// Skip rules restricted purely to port/source/user without domain or ip matchers
	if len(stringsOf(rule["domain"])) == 0 && len(stringsOf(rule["ip"])) == 0 {
		for _, k := range []string{"port", "sourcePort", "source", "user", "attrs"} {
			if _, present := rule[k]; present {
				return false
			}
		}
	}
	return true
}

func isCatchAllRule(rule map[string]interface{}) bool {
	for _, k := range []string{"domain", "ip", "port", "sourcePort", "source", "protocol", "network", "user", "attrs"} {
		if _, present := rule[k]; present {
			return false
		}
	}
	_, hasOut := rule["outboundTag"].(string)
	_, hasBal := rule["balancerTag"].(string)
	return hasOut || hasBal
}

func deepCopyMap(m map[string]interface{}) (map[string]interface{}, error) {
	raw, err := json.Marshal(m)
	if err != nil {
		return nil, err
	}
	var out map[string]interface{}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out, nil
}
