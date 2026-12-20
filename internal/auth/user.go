package auth

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"
	"xkeen-panel/internal/models"

	"golang.org/x/crypto/bcrypt"
)

type UserManager struct {
	dataDir string
	user    *models.User
	mu      sync.RWMutex
	// Holds the setup data until TOTP is confirmed
	pendingSetup *models.User
	// Holds a newly generated TOTP secret while re-enabling TOTP from settings
	pendingTOTP string
}

func NewUserManager(dataDir string) *UserManager {
	return &UserManager{dataDir: dataDir}
}

func (um *UserManager) userFilePath() string {
	return filepath.Join(um.dataDir, "user.json")
}

// Load reads the stored user.
func (um *UserManager) Load() error {
	um.mu.Lock()
	defer um.mu.Unlock()

	data, err := os.ReadFile(um.userFilePath())
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}

	var user models.User
	if err := json.Unmarshal(data, &user); err != nil {
		return err
	}
	um.user = &user
	return nil
}

// SetupRequired reports whether no account exists yet.
func (um *UserManager) SetupRequired() bool {
	um.mu.RLock()
	defer um.mu.RUnlock()
	return um.user == nil
}

// CreatePendingUser builds the account in memory, before TOTP is confirmed.
func (um *UserManager) CreatePendingUser(username, password, totpSecret string) error {
	um.mu.Lock()
	defer um.mu.Unlock()

	hash, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return err
	}

	jwtSecret, err := generateRandomKey(32)
	if err != nil {
		return err
	}

	um.pendingSetup = &models.User{
		Username:     username,
		PasswordHash: string(hash),
		TOTPSecret:   totpSecret,
		JWTSecret:    jwtSecret,
		CreatedAt:    time.Now(),
	}
	return nil
}

// ConfirmSetup persists the pending account.
func (um *UserManager) ConfirmSetup() error {
	um.mu.Lock()
	defer um.mu.Unlock()

	if um.pendingSetup == nil {
		return os.ErrNotExist
	}

	if err := os.MkdirAll(um.dataDir, 0700); err != nil {
		return err
	}

	data, err := json.MarshalIndent(um.pendingSetup, "", "  ")
	if err != nil {
		return err
	}

	if err := writeFileAtomic(um.userFilePath(), data, 0600); err != nil {
		return err
	}

	um.user = um.pendingSetup
	um.pendingSetup = nil
	return nil
}

// GetPendingTOTPSecret returns the TOTP secret of the pending setup.
func (um *UserManager) GetPendingTOTPSecret() string {
	um.mu.RLock()
	defer um.mu.RUnlock()
	if um.pendingSetup == nil {
		return ""
	}
	return um.pendingSetup.TOTPSecret
}

// ClearPendingSetupTOTP removes TOTP from the pending account (setup without 2FA).
func (um *UserManager) ClearPendingSetupTOTP() {
	um.mu.Lock()
	defer um.mu.Unlock()
	if um.pendingSetup != nil {
		um.pendingSetup.TOTPSecret = ""
	}
}

// TOTPEnabled reports whether the active account requires a TOTP code on password login.
func (um *UserManager) TOTPEnabled() bool {
	um.mu.RLock()
	defer um.mu.RUnlock()
	return um.user != nil && um.user.TOTPSecret != ""
}

// SetPendingTOTP stores a temporary TOTP secret while the user confirms enabling 2FA.
func (um *UserManager) SetPendingTOTP(secret string) {
	um.mu.Lock()
	defer um.mu.Unlock()
	um.pendingTOTP = secret
}

// GetPendingTOTP returns the pending TOTP secret for re-enabling 2FA.
func (um *UserManager) GetPendingTOTP() string {
	um.mu.RLock()
	defer um.mu.RUnlock()
	return um.pendingTOTP
}

// SetTOTPSecret updates and persists the account's TOTP secret (empty string disables TOTP).
func (um *UserManager) SetTOTPSecret(secret string) error {
	um.mu.Lock()
	defer um.mu.Unlock()
	if um.user == nil {
		return os.ErrNotExist
	}
	prev := um.user.TOTPSecret
	um.user.TOTPSecret = secret
	if err := um.persistLocked(); err != nil {
		um.user.TOTPSecret = prev
		return err
	}
	um.pendingTOTP = ""
	return nil
}

// HasPendingSetup reports whether setup was started but not finished.
func (um *UserManager) HasPendingSetup() bool {
	um.mu.RLock()
	defer um.mu.RUnlock()
	return um.pendingSetup != nil
}

// CheckPassword verifies the account password.
func (um *UserManager) CheckPassword(username, password string) bool {
	um.mu.RLock()
	defer um.mu.RUnlock()

	if um.user == nil || um.user.Username != username {
		return false
	}
	return bcrypt.CompareHashAndPassword([]byte(um.user.PasswordHash), []byte(password)) == nil
}

// GetUser returns a copy of the account.
func (um *UserManager) GetUser() *models.User {
	um.mu.RLock()
	defer um.mu.RUnlock()
	if um.user == nil {
		return nil
	}
	u := *um.user
	return &u
}

// persistLocked writes the current account to disk. Call with um.mu held.
func (um *UserManager) persistLocked() error {
	if um.user == nil {
		return os.ErrNotExist
	}
	if err := os.MkdirAll(um.dataDir, 0700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(um.user, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(um.userFilePath(), data, 0600)
}

func writeFileAtomic(path string, data []byte, perm os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer func() {
		tmp.Close()
		os.Remove(tmpName)
	}()
	if _, err := tmp.Write(data); err != nil {
		return err
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmpName, perm); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}

func generateRandomKey(length int) (string, error) {
	bytes := make([]byte, length)
	if _, err := rand.Read(bytes); err != nil {
		return "", err
	}
	return hex.EncodeToString(bytes), nil
}
