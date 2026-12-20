package api

import (
	"encoding/json"
	"net"
	"net/http"
	"strings"
	"xkeen-panel/internal/auth"
	"xkeen-panel/internal/models"
)

type AuthHandler struct {
	userManager *auth.UserManager
	rateLimiter *RateLimiter
	cfg         *models.Config
}

func NewAuthHandler(um *auth.UserManager, rl *RateLimiter, cfg *models.Config) *AuthHandler {
	return &AuthHandler{userManager: um, rateLimiter: rl, cfg: cfg}
}

// HandleAuthStatus — GET /api/auth/status
func (h *AuthHandler) HandleAuthStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"setup_required":  h.userManager.SetupRequired(),
		"passkey_enabled": h.userManager.HasWebAuthnCredentials(),
		"totp_enabled":    h.userManager.TOTPEnabled(),
	})
}

// HandleSetup — POST /api/auth/setup
func (h *AuthHandler) HandleSetup(w http.ResponseWriter, r *http.Request) {
	if !h.userManager.SetupRequired() {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error": "пользователь уже настроен",
		})
		return
	}

	var req models.SetupRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "неверный формат запроса"})
		return
	}

	if req.Username == "" || req.Password == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "логин и пароль обязательны"})
		return
	}

	if len(req.Password) < 8 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "пароль должен быть не менее 8 символов"})
		return
	}

	// Generate the TOTP secret
	secret, qrBase64, err := auth.GenerateTOTP(req.Username)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "ошибка генерации TOTP"})
		return
	}

	// Create the pending account
	if err := h.userManager.CreatePendingUser(req.Username, req.Password, secret); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "ошибка создания пользователя"})
		return
	}

	writeJSON(w, http.StatusOK, map[string]string{
		"totp_secret": secret,
		"totp_qr":     qrBase64,
	})
}

// HandleSetupConfirm — POST /api/auth/setup/confirm
func (h *AuthHandler) HandleSetupConfirm(w http.ResponseWriter, r *http.Request) {
	if !h.userManager.HasPendingSetup() {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "setup не начат"})
		return
	}

	var req models.SetupConfirmRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "неверный формат запроса"})
		return
	}

	if req.SkipTOTP {
		h.userManager.ClearPendingSetupTOTP()
	} else {
		secret := h.userManager.GetPendingTOTPSecret()
		if !auth.ValidateTOTP(req.Code, secret) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "неверный TOTP-код"})
			return
		}
	}

	if err := h.userManager.ConfirmSetup(); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "ошибка сохранения пользователя"})
		return
	}

	user := h.userManager.GetUser()
	token, err := auth.GenerateToken(user.Username, user.JWTSecret)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "ошибка генерации токена"})
		return
	}

	writeJSON(w, http.StatusOK, map[string]string{"token": token})
}

// HandleLogin — POST /api/auth/login
func (h *AuthHandler) HandleLogin(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r, h.cfg.TrustProxyHeaders)

	var req models.LoginRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "неверный формат запроса"})
		return
	}

	if !h.userManager.CheckPassword(req.Username, req.Password) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "неверный логин или пароль"})
		return
	}

	user := h.userManager.GetUser()
	if user.TOTPSecret != "" && !auth.ValidateTOTP(req.TOTPCode, user.TOTPSecret) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "неверный TOTP-код"})
		return
	}

	token, err := auth.GenerateToken(user.Username, user.JWTSecret)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "ошибка генерации токена"})
		return
	}

	// Reset the rate limiter after a successful login
	h.rateLimiter.Reset(strings.TrimSpace(ip))

	writeJSON(w, http.StatusOK, map[string]string{"token": token})
}

// HandleDisableTOTP — POST /api/account/totp/disable
func (h *AuthHandler) HandleDisableTOTP(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "неверный формат запроса"})
		return
	}
	user := h.userManager.GetUser()
	if user == nil || !h.userManager.CheckPassword(user.Username, req.Password) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "неверный пароль"})
		return
	}
	if err := h.userManager.SetTOTPSecret(""); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "не удалось сохранить настройки"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{"totp_enabled": false})
}

// HandleBeginTOTP — POST /api/account/totp/begin
func (h *AuthHandler) HandleBeginTOTP(w http.ResponseWriter, r *http.Request) {
	user := h.userManager.GetUser()
	if user == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "пользователь не найден"})
		return
	}
	secret, qrBase64, err := auth.GenerateTOTP(user.Username)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "ошибка генерации TOTP"})
		return
	}
	h.userManager.SetPendingTOTP(secret)
	writeJSON(w, http.StatusOK, map[string]string{
		"totp_secret": secret,
		"totp_qr":     qrBase64,
	})
}

// HandleConfirmTOTP — POST /api/account/totp/confirm
func (h *AuthHandler) HandleConfirmTOTP(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Code string `json:"code"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "неверный формат запроса"})
		return
	}
	secret := h.userManager.GetPendingTOTP()
	if secret == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "настройка TOTP не начата"})
		return
	}
	if !auth.ValidateTOTP(req.Code, secret) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "неверный TOTP-код"})
		return
	}
	if err := h.userManager.SetTOTPSecret(secret); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "не удалось сохранить настройки"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{"totp_enabled": true})
}

// clientIP identifies a client for rate limiting. X-Forwarded-For is honoured
// ONLY with trust_proxy_headers — it is trivially spoofed on the direct socket —
// and the rightmost hop is taken, the one the trusted proxy appended.
// Ephemeral TCP ports are stripped from RemoteAddr so opening a new connection
// cannot bypass per-IP rate limiting.
func clientIP(r *http.Request, trustProxy bool) string {
	if trustProxy {
		if forwarded := r.Header.Get("X-Forwarded-For"); forwarded != "" {
			parts := strings.Split(forwarded, ",")
			return stripHostPort(strings.TrimSpace(parts[len(parts)-1]))
		}
	}
	return stripHostPort(r.RemoteAddr)
}

func stripHostPort(addr string) string {
	if host, _, err := net.SplitHostPort(addr); err == nil {
		return host
	}
	return strings.TrimSpace(addr)
}

func writeJSON(w http.ResponseWriter, status int, data interface{}) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(data)
}
