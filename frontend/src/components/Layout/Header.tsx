import React from 'react';
import './Header.css';

interface HeaderProps {
  onToggleSidebar?: () => void;
  isSidebarCollapsed?: boolean;
}

const Header: React.FC<HeaderProps> = ({ onToggleSidebar, isSidebarCollapsed = false }) => {
  let adminEmail = '';
  try {
    const saved = localStorage.getItem('admin_auth_session');
    if (saved) {
      adminEmail = JSON.parse(saved)?.email || '';
    }
    if (!adminEmail) {
      adminEmail = localStorage.getItem('auth_current_email') || localStorage.getItem('auth_bypass_user') || '';
    }
  } catch {}

  const handleLogoutClick = () => {
    window.dispatchEvent(new CustomEvent('auth:request_logout'));
  };

  return (
    <header className="header">
      <div className="header-content">
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
          {onToggleSidebar && (
            <button
              type="button"
              className="mobile-hamburger-btn"
              onClick={onToggleSidebar}
              aria-label="Toggle Left Navigation Sidebar"
              title={isSidebarCollapsed ? 'Expand Sidebar Menu' : 'Collapse Sidebar Menu'}
            >
              ☰
            </button>
          )}
          <h2>DealsOptimised Hub</h2>
        </div>
        <div className="header-actions">
          <span className="status-indicator">
            <span className="status-dot"></span>
            <span className="status-text">Online</span>
          </span>
          {adminEmail && (
            <span className="header-user-email" title={`Signed in as ${adminEmail}`}>
              {adminEmail}
            </span>
          )}
          <button
            type="button"
            className="header-logout-btn"
            onClick={handleLogoutClick}
            title="Log out and return to Sign-In screen"
          >
            🚪 Log Out
          </button>
        </div>
      </div>
    </header>
  );
};

export default Header;
