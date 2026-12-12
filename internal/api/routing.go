package api

import (
	"encoding/json"
	"net/http"

	"xkeen-panel/internal/xkeen"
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
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"unavailable": h.unavailable(),
		"routing":     h.store.Get(),
		"geo_files":   xkeen.GeoDatFiles(rt),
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
	})
}
