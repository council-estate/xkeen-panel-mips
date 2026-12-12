package api

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"time"
	"xkeen-panel/internal/auth"
)

type contextKey string

const usernameKey contextKey = "username"

// AuthMiddleware validates the JWT from the Authorization header only.
func AuthMiddleware(userManager *auth.UserManager) func(http.Handler) http.Handler {
	return authMiddleware(userManager, false)
}

// SSEAuthMiddleware validates the JWT from Authorization or the ?token= query
// parameter (EventSource cannot send custom headers).
func SSEAuthMiddleware(userManager *auth.UserManager) func(http.Handler) http.Handler {
	return authMiddleware(userManager, true)
}

func authMiddleware(userManager *auth.UserManager, allowQueryToken bool) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			header := r.Header.Get("Authorization")

			// Fall back to the token query param only on SSE routes
			if header == "" && allowQueryToken {
				if t := r.URL.Query().Get("token"); t != "" {
					header = "Bearer " + t
				}
			}

			if header == "" {
				http.Error(w, `{"error":"отсутствует токен авторизации"}`, http.StatusUnauthorized)
				return
			}

			parts := strings.SplitN(header, " ", 2)
			if len(parts) != 2 || parts[0] != "Bearer" {
				http.Error(w, `{"error":"неверный формат токена"}`, http.StatusUnauthorized)
				return
			}

			user := userManager.GetUser()
			if user == nil {
				http.Error(w, `{"error":"пользователь не настроен"}`, http.StatusUnauthorized)
				return
			}

			username, err := auth.ValidateToken(parts[1], user.JWTSecret)
			if err != nil {
				http.Error(w, `{"error":"невалидный или просроченный токен"}`, http.StatusUnauthorized)
				return
			}

			ctx := context.WithValue(r.Context(), usernameKey, username)
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

// RateLimiter is a simple per-IP limiter for login attempts.
type RateLimiter struct {
	mu          sync.Mutex
	attempts    map[string][]time.Time
	maxAttempts int
	window      time.Duration
}

func NewRateLimiter(maxAttempts int, window time.Duration) *RateLimiter {
	return &RateLimiter{
		attempts:    make(map[string][]time.Time),
		maxAttempts: maxAttempts,
		window:      window,
	}
}

const maxTrackedIPs = 1024

// Allow reports whether a request from this IP may proceed.
func (rl *RateLimiter) Allow(ip string) bool {
	rl.mu.Lock()
	defer rl.mu.Unlock()

	now := time.Now()
	cutoff := now.Add(-rl.window)

	// Sweep stale entries if map grows large so memory stays bounded on routers
	if len(rl.attempts) >= maxTrackedIPs {
		for k, list := range rl.attempts {
			kept := list[:0]
			for _, t := range list {
				if t.After(cutoff) {
					kept = append(kept, t)
				}
			}
			if len(kept) == 0 {
				delete(rl.attempts, k)
			} else {
				rl.attempts[k] = kept
			}
		}
	}

	// Drop attempts outside the window
	var recent []time.Time
	for _, t := range rl.attempts[ip] {
		if t.After(cutoff) {
			recent = append(recent, t)
		}
	}
	if len(recent) == 0 {
		delete(rl.attempts, ip)
	} else {
		rl.attempts[ip] = recent
	}

	if len(recent) >= rl.maxAttempts {
		return false
	}

	rl.attempts[ip] = append(recent, now)
	return true
}

// Reset clears the counter for an IP after a successful login.
func (rl *RateLimiter) Reset(ip string) {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	delete(rl.attempts, ip)
}

// SecurityHeadersMiddleware sets basic browser hardening headers on every response.
func SecurityHeadersMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		next.ServeHTTP(w, r)
	})
}

// MaxBytesMiddleware caps request body size so oversized payloads cannot OOM the router.
func MaxBytesMiddleware(limit int64) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Body != nil {
				r.Body = http.MaxBytesReader(w, r.Body, limit)
			}
			next.ServeHTTP(w, r)
		})
	}
}
func RateLimitMiddleware(limiter *RateLimiter, trustProxy bool) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !limiter.Allow(clientIP(r, trustProxy)) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusTooManyRequests)
				w.Write([]byte(`{"error":"слишком много попыток, попробуйте позже"}`))
				return
			}

			next.ServeHTTP(w, r)
		})
	}
}
