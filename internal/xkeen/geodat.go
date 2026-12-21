package xkeen

import (
	"bufio"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

const maxProtoFrameBytes = 32 << 20

// geoAttrFilter represents one @attr or @!attr filter on a geosite tag.
type geoAttrFilter struct {
	key    string
	negate bool
}

// parseGeoSpec parses "geosite:tag@attr", "geoip:ru", or "ext:file.dat:tag@!cn".
// defaultFile is used when the spec does not start with "ext:".
func parseGeoSpec(spec, prefix, defaultFile string) (file, code string, attrs []geoAttrFilter, ok bool) {
	if strings.HasPrefix(spec, "ext:") {
		rest := strings.TrimPrefix(spec, "ext:")
		idx := strings.IndexByte(rest, ':')
		if idx <= 0 || idx == len(rest)-1 {
			return "", "", nil, false
		}
		file = rest[:idx]
		tag := rest[idx+1:]
		code, attrs = splitGeoTagAttrs(tag)
		return file, code, attrs, code != ""
	}
	if strings.HasPrefix(spec, prefix) {
		tag := strings.TrimPrefix(spec, prefix)
		code, attrs = splitGeoTagAttrs(tag)
		return defaultFile, code, attrs, code != ""
	}
	return "", "", nil, false
}

func splitGeoTagAttrs(tag string) (string, []geoAttrFilter) {
	parts := strings.Split(tag, "@")
	code := strings.TrimSpace(parts[0])
	if len(parts) == 1 {
		return code, nil
	}
	attrs := make([]geoAttrFilter, 0, len(parts)-1)
	for _, raw := range parts[1:] {
		raw = strings.ToLower(strings.TrimSpace(raw))
		if raw == "" {
			continue
		}
		neg := strings.HasPrefix(raw, "!")
		if neg {
			raw = strings.TrimPrefix(raw, "!")
		}
		if raw != "" {
			attrs = append(attrs, geoAttrFilter{key: raw, negate: neg})
		}
	}
	return code, attrs
}

// resolveDatPath locates a .dat file in Xray's dat directory.
// If defaultFile (e.g. "geosite.dat") is missing, falls back to "*_v2fly.dat".
func resolveDatPath(datDir, file string) string {
	if datDir == "" || file == "" {
		return ""
	}
	// Reject path traversal in ext: rules
	if filepath.Base(file) != file {
		return ""
	}
	p := filepath.Join(datDir, file)
	if _, err := os.Stat(p); err == nil {
		return p
	}
	if file == "geosite.dat" {
		alt := filepath.Join(datDir, "geosite_v2fly.dat")
		if _, err := os.Stat(alt); err == nil {
			return alt
		}
	}
	if file == "geoip.dat" {
		alt := filepath.Join(datDir, "geoip_v2fly.dat")
		if _, err := os.Stat(alt); err == nil {
			return alt
		}
	}
	return ""
}

// matchGeoSiteFile streams a v2ray/xray geosite .dat file and checks whether
// domain matches the requested country_code (and optional @attr filters).
// Returns (matched, matchedItemDescription, err).
func matchGeoSiteFile(path, code string, attrs []geoAttrFilter, domain string) (bool, string, error) {
	f, err := os.Open(path)
	if err != nil {
		return false, "", err
	}
	defer f.Close()

	br := bufio.NewReaderSize(f, 64*1024)
	for {
		tag, err := binary.ReadUvarint(br)
		if errors.Is(err, io.EOF) {
			return false, "", nil
		}
		if err != nil {
			return false, "", err
		}
		fieldNum := tag >> 3
		wireType := tag & 7
		if fieldNum != 1 || wireType != 2 {
			if err := skipProtoField(br, wireType); err != nil {
				return false, "", err
			}
			continue
		}

		length, err := binary.ReadUvarint(br)
		if err != nil {
			return false, "", err
		}
		if length > maxProtoFrameBytes {
			return false, "", fmt.Errorf("слишком большая запись в %s", filepath.Base(path))
		}

		lr := &io.LimitedReader{R: br, N: int64(length)}
		matched, desc, err := scanGeoSiteEntry(lr, code, attrs, domain)
		if err != nil {
			return false, "", err
		}
		if matched {
			return true, desc, nil
		}
		if lr.N > 0 {
			if _, err := io.Copy(io.Discard, lr); err != nil {
				return false, "", err
			}
		}
	}
}

func scanGeoSiteEntry(lr *io.LimitedReader, wantCode string, attrs []geoAttrFilter, domain string) (bool, string, error) {
	br := bufio.NewReader(lr)
	codeMatched := false
	codeSeen := false
	var deferred [][]byte

	for {
		tag, err := binary.ReadUvarint(br)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return false, "", err
		}
		fieldNum := tag >> 3
		wireType := tag & 7

		switch {
		case fieldNum == 1 && wireType == 2:
			raw, err := readProtoBytes(br)
			if err != nil {
				return false, "", err
			}
			codeSeen = true
			if !strings.EqualFold(string(raw), wantCode) {
				// Fast path: skip remaining domains in this entry without decoding them
				return false, "", nil
			}
			codeMatched = true
			for _, domBytes := range deferred {
				if ok, desc := matchProtoDomain(domBytes, attrs, domain); ok {
					return true, desc, nil
				}
			}
			deferred = nil

		case fieldNum == 2 && wireType == 2:
			raw, err := readProtoBytes(br)
			if err != nil {
				return false, "", err
			}
			if !codeSeen {
				deferred = append(deferred, raw)
				continue
			}
			if codeMatched {
				if ok, desc := matchProtoDomain(raw, attrs, domain); ok {
					return true, desc, nil
				}
			}

		default:
			if err := skipProtoField(br, wireType); err != nil {
				return false, "", err
			}
		}
	}
	return false, "", nil
}

func matchProtoDomain(buf []byte, wantAttrs []geoAttrFilter, domain string) (bool, string) {
	var domType uint64
	var value string
	var attrMap map[string]bool

	for len(buf) > 0 {
		tag, n := binary.Uvarint(buf)
		if n <= 0 {
			return false, ""
		}
		buf = buf[n:]
		fieldNum := tag >> 3
		wireType := tag & 7

		switch {
		case fieldNum == 1 && wireType == 0:
			v, m := binary.Uvarint(buf)
			if m <= 0 {
				return false, ""
			}
			domType = v
			buf = buf[m:]
		case fieldNum == 2 && wireType == 2:
			raw, rest, ok := consumeProtoBytes(buf)
			if !ok {
				return false, ""
			}
			value = string(raw)
			buf = rest
		case fieldNum == 3 && wireType == 2:
			raw, rest, ok := consumeProtoBytes(buf)
			if !ok {
				return false, ""
			}
			buf = rest
			if len(wantAttrs) > 0 {
				if key, active := parseProtoAttribute(raw); key != "" && active {
					if attrMap == nil {
						attrMap = map[string]bool{}
					}
					attrMap[key] = true
				}
			}
		default:
			rest, ok := skipProtoFieldSlice(buf, wireType)
			if !ok {
				return false, ""
			}
			buf = rest
		}
	}

	if value == "" {
		return false, ""
	}
	for _, f := range wantAttrs {
		has := attrMap[f.key]
		if f.negate && has {
			return false, ""
		}
		if !f.negate && !has {
			return false, ""
		}
	}

	switch domType {
	case 0: // Plain (keyword)
		if strings.Contains(domain, strings.ToLower(value)) {
			return true, "keyword:" + value
		}
	case 1: // Regex
		if re, err := regexp.Compile(value); err == nil && re.MatchString(domain) {
			return true, "regexp:" + value
		}
	case 2: // Root domain (exact or subdomain)
		if matchRootDomain(domain, value) {
			return true, "domain:" + value
		}
	case 3: // Full domain
		if strings.EqualFold(domain, value) {
			return true, "full:" + value
		}
	}
	return false, ""
}

func parseProtoAttribute(buf []byte) (string, bool) {
	var key string
	active := true
	for len(buf) > 0 {
		tag, n := binary.Uvarint(buf)
		if n <= 0 {
			return "", false
		}
		buf = buf[n:]
		fieldNum := tag >> 3
		wireType := tag & 7
		switch {
		case fieldNum == 1 && wireType == 2:
			raw, rest, ok := consumeProtoBytes(buf)
			if !ok {
				return "", false
			}
			key = strings.ToLower(string(raw))
			buf = rest
		case fieldNum == 2 && wireType == 0:
			v, m := binary.Uvarint(buf)
			if m <= 0 {
				return "", false
			}
			active = v != 0
			buf = buf[m:]
		case fieldNum == 3 && wireType == 0:
			_, m := binary.Uvarint(buf)
			if m <= 0 {
				return "", false
			}
			active = true
			buf = buf[m:]
		default:
			rest, ok := skipProtoFieldSlice(buf, wireType)
			if !ok {
				return "", false
			}
			buf = rest
		}
	}
	return key, active
}

// matchGeoIPFile streams a v2ray/xray geoip .dat file and checks whether targetIP
// matches the requested country_code. Returns (matched, matchedCIDR, err).
func matchGeoIPFile(path, code string, targetIP net.IP) (bool, string, error) {
	f, err := os.Open(path)
	if err != nil {
		return false, "", err
	}
	defer f.Close()

	br := bufio.NewReaderSize(f, 64*1024)
	for {
		tag, err := binary.ReadUvarint(br)
		if errors.Is(err, io.EOF) {
			return false, "", nil
		}
		if err != nil {
			return false, "", err
		}
		fieldNum := tag >> 3
		wireType := tag & 7
		if fieldNum != 1 || wireType != 2 {
			if err := skipProtoField(br, wireType); err != nil {
				return false, "", err
			}
			continue
		}

		length, err := binary.ReadUvarint(br)
		if err != nil {
			return false, "", err
		}
		if length > maxProtoFrameBytes {
			return false, "", fmt.Errorf("слишком большая запись в %s", filepath.Base(path))
		}

		lr := &io.LimitedReader{R: br, N: int64(length)}
		matched, cidr, err := scanGeoIPEntry(lr, code, targetIP)
		if err != nil {
			return false, "", err
		}
		if matched {
			return true, cidr, nil
		}
		if lr.N > 0 {
			if _, err := io.Copy(io.Discard, lr); err != nil {
				return false, "", err
			}
		}
	}
}

func scanGeoIPEntry(lr *io.LimitedReader, wantCode string, targetIP net.IP) (bool, string, error) {
	br := bufio.NewReader(lr)
	codeMatched := false
	codeSeen := false
	reverseMatch := false
	matchedCIDR := ""
	var deferred [][]byte

	for {
		tag, err := binary.ReadUvarint(br)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return false, "", err
		}
		fieldNum := tag >> 3
		wireType := tag & 7

		switch {
		case fieldNum == 1 && wireType == 2:
			raw, err := readProtoBytes(br)
			if err != nil {
				return false, "", err
			}
			codeSeen = true
			if !strings.EqualFold(string(raw), wantCode) {
				return false, "", nil
			}
			codeMatched = true
			for _, cidrBytes := range deferred {
				if matchedCIDR == "" {
					if ok, desc := matchProtoCIDR(cidrBytes, targetIP); ok {
						matchedCIDR = desc
					}
				}
			}
			deferred = nil

		case fieldNum == 2 && wireType == 2:
			raw, err := readProtoBytes(br)
			if err != nil {
				return false, "", err
			}
			if !codeSeen {
				deferred = append(deferred, raw)
				continue
			}
			if codeMatched && matchedCIDR == "" {
				if ok, desc := matchProtoCIDR(raw, targetIP); ok {
					matchedCIDR = desc
				}
			}

		case fieldNum == 3 && wireType == 0:
			v, err := binary.ReadUvarint(br)
			if err != nil {
				return false, "", err
			}
			reverseMatch = v != 0

		default:
			if err := skipProtoField(br, wireType); err != nil {
				return false, "", err
			}
		}
	}

	if !codeMatched {
		return false, "", nil
	}
	if reverseMatch {
		if matchedCIDR == "" {
			return true, "!" + wantCode, nil
		}
		return false, "", nil
	}
	return matchedCIDR != "", matchedCIDR, nil
}

func matchProtoCIDR(buf []byte, targetIP net.IP) (bool, string) {
	var ipBytes []byte
	var prefix uint64

	for len(buf) > 0 {
		tag, n := binary.Uvarint(buf)
		if n <= 0 {
			return false, ""
		}
		buf = buf[n:]
		fieldNum := tag >> 3
		wireType := tag & 7

		switch {
		case fieldNum == 1 && wireType == 2:
			raw, rest, ok := consumeProtoBytes(buf)
			if !ok {
				return false, ""
			}
			ipBytes = raw
			buf = rest
		case fieldNum == 2 && wireType == 0:
			v, m := binary.Uvarint(buf)
			if m <= 0 {
				return false, ""
			}
			prefix = v
			buf = buf[m:]
		default:
			rest, ok := skipProtoFieldSlice(buf, wireType)
			if !ok {
				return false, ""
			}
			buf = rest
		}
	}

	if len(ipBytes) != 4 && len(ipBytes) != 16 {
		return false, ""
	}
	var target []byte
	if len(ipBytes) == 4 {
		target = targetIP.To4()
		if target == nil || prefix > 32 {
			return false, ""
		}
	} else {
		if targetIP.To4() != nil {
			return false, ""
		}
		target = targetIP.To16()
		if target == nil || prefix > 128 {
			return false, ""
		}
	}

	if !ipPrefixMatches(ipBytes, target, int(prefix)) {
		return false, ""
	}
	return true, fmt.Sprintf("%s/%d", net.IP(ipBytes).String(), prefix)
}

func ipPrefixMatches(netIP, target []byte, prefix int) bool {
	fullBytes := prefix / 8
	remBits := prefix % 8
	for i := 0; i < fullBytes; i++ {
		if netIP[i] != target[i] {
			return false
		}
	}
	if remBits > 0 {
		mask := byte(0xff << (8 - remBits))
		if (netIP[fullBytes] & mask) != (target[fullBytes] & mask) {
			return false
		}
	}
	return true
}

func readProtoBytes(br *bufio.Reader) ([]byte, error) {
	length, err := binary.ReadUvarint(br)
	if err != nil {
		return nil, err
	}
	if length > maxProtoFrameBytes {
		return nil, errors.New("protobuf field exceeds maximum size")
	}
	buf := make([]byte, length)
	if _, err := io.ReadFull(br, buf); err != nil {
		return nil, err
	}
	return buf, nil
}

func skipProtoField(br *bufio.Reader, wireType uint64) error {
	switch wireType {
	case 0:
		_, err := binary.ReadUvarint(br)
		return err
	case 1:
		_, err := io.CopyN(io.Discard, br, 8)
		return err
	case 2:
		length, err := binary.ReadUvarint(br)
		if err != nil {
			return err
		}
		if length > maxProtoFrameBytes {
			return errors.New("protobuf field exceeds maximum size")
		}
		_, err = io.CopyN(io.Discard, br, int64(length))
		return err
	case 5:
		_, err := io.CopyN(io.Discard, br, 4)
		return err
	default:
		return fmt.Errorf("неподдерживаемый protobuf wire type %d", wireType)
	}
}

func consumeProtoBytes(buf []byte) ([]byte, []byte, bool) {
	length, n := binary.Uvarint(buf)
	if n <= 0 || length > uint64(len(buf)-n) {
		return nil, nil, false
	}
	return buf[n : n+int(length)], buf[n+int(length):], true
}

func skipProtoFieldSlice(buf []byte, wireType uint64) ([]byte, bool) {
	switch wireType {
	case 0:
		_, n := binary.Uvarint(buf)
		if n <= 0 {
			return nil, false
		}
		return buf[n:], true
	case 1:
		if len(buf) < 8 {
			return nil, false
		}
		return buf[8:], true
	case 2:
		_, rest, ok := consumeProtoBytes(buf)
		return rest, ok
	case 5:
		if len(buf) < 4 {
			return nil, false
		}
		return buf[4:], true
	default:
		return nil, false
	}
}

func matchRootDomain(domain, root string) bool {
	domain = strings.ToLower(strings.TrimSuffix(domain, "."))
	root = strings.ToLower(strings.TrimSuffix(root, "."))
	if domain == "" || root == "" {
		return false
	}
	return domain == root || strings.HasSuffix(domain, "."+root)
}

var privateCIDRs = func() []*net.IPNet {
	list := []string{
		"0.0.0.0/8",
		"10.0.0.0/8",
		"100.64.0.0/10",
		"127.0.0.0/8",
		"169.254.0.0/16",
		"172.16.0.0/12",
		"192.0.0.0/24",
		"192.0.2.0/24",
		"192.168.0.0/16",
		"198.18.0.0/15",
		"198.51.100.0/24",
		"203.0.113.0/24",
		"224.0.0.0/4",
		"240.0.0.0/4",
		"::1/128",
		"fc00::/7",
		"fe80::/10",
		"ff00::/8",
	}
	out := make([]*net.IPNet, 0, len(list))
	for _, s := range list {
		if _, n, err := net.ParseCIDR(s); err == nil {
			out = append(out, n)
		}
	}
	return out
}()

func matchPrivateIP(ip net.IP) (bool, string) {
	for _, cidr := range privateCIDRs {
		if cidr.Contains(ip) {
			return true, cidr.String()
		}
	}
	return false, ""
}

// IsGeoIPFileName reports whether a .dat filename is a GeoIP database (like geoip.dat,
// geoip_v2fly.dat, zkeenip.dat, geoip_zkeenip.dat) rather than a GeoSite database.
func IsGeoIPFileName(file string) bool {
	base := strings.ToLower(strings.TrimSuffix(filepath.Base(file), ".dat"))
	return strings.Contains(base, "geoip") || strings.HasSuffix(base, "ip")
}

// ListGeoDatTags streams a geosite or geoip .dat file and returns all sorted category tags
// without decoding any domain/CIDR payloads (minimal RAM on MIPS routers).
func ListGeoDatTags(rt Runtime, file string) ([]string, error) {
	if rt.XrayConfDir == "" {
		return nil, fmt.Errorf("директория конфигов Xray не настроена")
	}
	if file == "" || filepath.Base(file) != file || filepath.Ext(file) != ".dat" {
		return nil, fmt.Errorf("некорректное имя файла геобазы")
	}
	datDir := filepath.Join(filepath.Dir(rt.XrayConfDir), "dat")
	path := filepath.Join(datDir, file)

	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("файл %s не найден", file)
	}
	defer f.Close()

	br := bufio.NewReaderSize(f, 64*1024)
	seen := map[string]bool{}
	var tags []string

	for {
		tag, err := binary.ReadUvarint(br)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, err
		}
		fieldNum := tag >> 3
		wireType := tag & 7
		if fieldNum != 1 || wireType != 2 {
			if err := skipProtoField(br, wireType); err != nil {
				return nil, err
			}
			continue
		}

		length, err := binary.ReadUvarint(br)
		if err != nil {
			return nil, err
		}
		if length > maxProtoFrameBytes {
			return nil, fmt.Errorf("слишком большая запись в %s", file)
		}

		lr := &io.LimitedReader{R: br, N: int64(length)}
		code, err := readEntryCode(lr)
		if err != nil {
			return nil, err
		}
		if lr.N > 0 {
			if _, err := io.Copy(io.Discard, lr); err != nil {
				return nil, err
			}
		}
		if code != "" {
			lower := strings.ToLower(code)
			if !seen[lower] {
				seen[lower] = true
				tags = append(tags, lower)
			}
		}
	}

	sort.Strings(tags)
	return tags, nil
}

func readEntryCode(lr *io.LimitedReader) (string, error) {
	br := bufio.NewReader(lr)
	for {
		tag, err := binary.ReadUvarint(br)
		if errors.Is(err, io.EOF) {
			return "", nil
		}
		if err != nil {
			return "", err
		}
		fieldNum := tag >> 3
		wireType := tag & 7
		if fieldNum == 1 && wireType == 2 {
			raw, err := readProtoBytes(br)
			if err != nil {
				return "", err
			}
			return strings.TrimSpace(string(raw)), nil
		}
		if err := skipProtoField(br, wireType); err != nil {
			return "", err
		}
	}
}
