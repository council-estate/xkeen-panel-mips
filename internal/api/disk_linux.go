//go:build linux

package api

import "syscall"

func diskUsageMB(path string) (usedMB, totalMB, freeMB int64, ok bool) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, 0, 0, false
	}
	if st.Bsize <= 0 {
		return 0, 0, 0, false
	}
	bsize := uint64(st.Bsize)
	total := (uint64(st.Blocks) * bsize) >> 20
	free := (uint64(st.Bavail) * bsize) >> 20
	used := uint64(0)
	if total > free {
		used = total - free
	}
	return int64(used), int64(total), int64(free), total > 0
}
