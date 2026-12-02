import React, { useState } from 'react';
import Sidebar from './Sidebar';
import Header from './Header';
import BottomNav from './BottomNav';
import './MainLayout.css';

interface MainLayoutProps {
  children: React.ReactNode;
}

const MainLayout: React.FC<MainLayoutProps> = ({ children }) => {
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('ui_sidebar_collapsed') === 'true';
    } catch {
      return false;
    }
  });

  const handleToggleSidebar = () => {
    if (typeof window !== 'undefined' && window.innerWidth <= 768) {
      setIsMobileSidebarOpen(prev => !prev);
    } else {
      setIsSidebarCollapsed(prev => {
        const next = !prev;
        try {
          localStorage.setItem('ui_sidebar_collapsed', String(next));
        } catch {}
        return next;
      });
    }
  };

  const handleCollapseOrClose = () => {
    if (typeof window !== 'undefined' && window.innerWidth <= 768) {
      setIsMobileSidebarOpen(false);
    } else {
      setIsSidebarCollapsed(true);
      try {
        localStorage.setItem('ui_sidebar_collapsed', 'true');
      } catch {}
    }
  };

  return (
    <div className={`main-layout ${isSidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
      {isMobileSidebarOpen && (
        <div
          className="sidebar-backdrop"
          onClick={() => setIsMobileSidebarOpen(false)}
          aria-label="Close Sidebar Backdrop"
        />
      )}
      <Sidebar
        isOpen={isMobileSidebarOpen}
        isCollapsed={isSidebarCollapsed}
        onClose={handleCollapseOrClose}
      />
      <div className="main-content">
        <Header
          onToggleSidebar={handleToggleSidebar}
          isSidebarCollapsed={isSidebarCollapsed}
        />
        <main className="content-area">
          {children}
        </main>
      </div>
      <BottomNav onOpenSidebar={() => setIsMobileSidebarOpen(true)} />
    </div>
  );
};

export default MainLayout;
