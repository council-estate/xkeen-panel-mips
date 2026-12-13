//go:build !linux

package api

func diskUsageMB(path string) (usedMB, totalMB, freeMB int64, ok bool) {
	return 0, 0, 0, false
}
