package api

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"xkeen-panel/internal/xkeen"

	"github.com/go-chi/chi/v5"
)

type RoutingHandler struct {
	store    *xkeen.RoutingStore
	detector *xkeen.Detector
	restart  func()
	logf     func(format string, args ...interface{})
}

func NewRoutingHandler(store *xkeen.RoutingStore, det *xkeen.Detector, restart func(), logf func(string, ...interface{})) *RoutingHandler {
	return &RoutingHandler{
		store:    store,
		detector: det,
		restart:  restart,
		logf:     logf,
	}
}

func (h *RoutingHandler) unavailable() string {
	rt := h.detector.Runtime()
	if rt.Core != xkeen.CoreXray {
		return "Маршрутизация из панели работает только с ядром Xray"
	}
	top := h.detector.Topology()
	if top.Mode != xkeen.TopologyPool && len(top.ProxyTags) == 0 {
		return "В конфиге Xray нет прокси-outbound — сначала добавьте подписку"
	}
	return ""
}

// HandleGet — GET /api/routing
func (h *RoutingHandler) HandleGet(w http.ResponseWriter, r *http.Request) {
	rt := h.detector.Runtime()
	top := h.detector.Topology()
	cfg := h.store.Get()
	if cfg.DomainStrategy == "" {
		cfg.DomainStrategy = xkeen.CurrentDomainStrategy(rt, top)
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"unavailable":    h.unavailable(),
		"routing":        cfg,
		"geo_files":      xkeen.GeoDatFiles(rt),
		"backup":         h.store.BackupInfo(),
		"external_rules": xkeen.ExternalRoutingRules(rt, top),
	})
}

// HandlePut — PUT /api/routing
func (h *RoutingHandler) HandlePut(w http.ResponseWriter, r *http.Request) {
	if reason := h.unavailable(); reason != "" {
		writeJSON(w, http.StatusConflict, map[string]string{"error": reason})
		return
	}

	var req xkeen.CustomRouting
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "неверный формат запроса"})
		return
	}

	norm, err := xkeen.NormalizeCustomRouting(req)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	rt := h.detector.Runtime()
	top := h.detector.Topology()
	changed, err := xkeen.ApplyCustomRouting(rt, top, norm)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	if err := h.store.Set(norm); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}

	if changed {
		h.detector.InvalidateTopology()
		if h.logf != nil {
			h.logf("[ROUTING] Правила обновлены (порядок: %v) — перезапускаю ядро", norm.Order)
		}
		if h.restart != nil {
			go h.restart()
		}
	}

	writeJSON(w, http.StatusOK, map[string]interface{}{
		"success":    true,
		"restarting": changed,
		"routing":    norm,
		"backup":     h.store.BackupInfo(),
	})
}

// HandleRollback — POST /api/routing/rollback
func (h *RoutingHandler) HandleRollback(w http.ResponseWriter, r *http.Request) {
	if reason := h.unavailable(); reason != "" {
		writeJSON(w, http.StatusConflict, map[string]string{"error": reason})
		return
	}

	backup, ok := h.store.Backup()
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "резервная копия маршрутов не найдена"})
		return
	}

	norm, err := xkeen.NormalizeCustomRouting(backup.Routing)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	rt := h.detector.Runtime()
	top := h.detector.Topology()
	changed, err := xkeen.ApplyCustomRouting(rt, top, norm)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	if err := h.store.Set(norm); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}

	if changed {
		h.detector.InvalidateTopology()
		if h.logf != nil {
			h.logf("[ROUTING] Откат к резервной копии от %s — перезапускаю ядро", backup.SavedAt.Format("2006-01-02 15:04:05"))
		}
		if h.restart != nil {
			go h.restart()
		}
	}

	writeJSON(w, http.StatusOK, map[string]interface{}{
		"success":    true,
		"restarting": changed,
		"routing":    norm,
		"backup":     h.store.BackupInfo(),
	})
}

// HandleCheck — POST /api/routing/check
func (h *RoutingHandler) HandleCheck(w http.ResponseWriter, r *http.Request) {
	if reason := h.unavailable(); reason != "" {
		writeJSON(w, http.StatusConflict, map[string]string{"error": reason})
		return
	}

	var req struct {
		Query string               `json:"query"`
		Draft *xkeen.CustomRouting `json:"draft,omitempty"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "неверный формат запроса"})
		return
	}

	dnsCtx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()

	rt := h.detector.Runtime()
	top := h.detector.Topology()
	res, err := xkeen.CheckRoute(dnsCtx, rt, top, req.Query, req.Draft)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	writeJSON(w, http.StatusOK, res)
}

// HandleAdopt — POST /api/routing/adopt
func (h *RoutingHandler) HandleAdopt(w http.ResponseWriter, r *http.Request) {
	if reason := h.unavailable(); reason != "" {
		writeJSON(w, http.StatusConflict, map[string]string{"error": reason})
		return
	}

	var req struct {
		Index     int    `json:"index"`
		GroupName string `json:"group_name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "неверный формат запроса"})
		return
	}

	rt := h.detector.Runtime()
	top := h.detector.Topology()
	norm, changed, err := xkeen.AdoptExternalRule(rt, top, h.store, req.Index, req.GroupName)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	if changed {
		h.detector.InvalidateTopology()
		if h.logf != nil {
			h.logf("[ROUTING] Правило #%d перенесено из 05_routing.json в «Маршруты» — перезапускаю ядро", req.Index)
		}
		if h.restart != nil {
			go h.restart()
		}
	}

	writeJSON(w, http.StatusOK, map[string]interface{}{
		"success":        true,
		"restarting":     changed,
		"routing":        norm,
		"backup":         h.store.BackupInfo(),
		"external_rules": xkeen.ExternalRoutingRules(rt, top),
	})
}

// HandleGeoDatTags — GET /api/routing/geodat/{file}
func (h *RoutingHandler) HandleGeoDatTags(w http.ResponseWriter, r *http.Request) {
	file := chi.URLParam(r, "file")
	rt := h.detector.Runtime()
	tags, err := xkeen.ListGeoDatTags(rt, file)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"file":  file,
		"is_ip": xkeen.IsGeoIPFileName(file),
		"tags":  tags,
	})
}
