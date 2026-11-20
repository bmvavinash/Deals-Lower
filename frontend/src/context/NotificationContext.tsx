import React, { createContext, useContext, useState, useCallback, useEffect, ReactNode } from 'react';

export type NotificationType = 'success' | 'error' | 'info' | 'warning';

export interface Notification {
  id: string;
  type: NotificationType;
  message: string;
  source: string;
  page: string;
  timestamp: number;
  read: boolean;
  title?: string;
  target?: string;
  resolved?: boolean;
}

export interface NotificationInput {
  type: NotificationType;
  message: string;
  source: string;
  page: string;
  title?: string;
  target?: string;
}

export interface DaemonStatusData {
  status: 'online' | 'lagging' | 'offline';
  heartbeatAgeSec: number | null;
  upcomingSlot?: {
    inWindow: boolean;
    minutesUntil: number | null;
    slot: { hour: number; minute: number; label: string } | null;
  };
  dependentFeatures?: Array<{
    name: string;
    dependency: string;
    status: string;
  }>;
}

interface NotificationContextType {
  notifications: Notification[];
  activeToasts: Notification[];
  daemonStatus: DaemonStatusData | null;
  addNotification: (notification: NotificationInput) => void;
  removeToast: (id: string) => void;
  markAsRead: (id: string) => void;
  clearAll: () => void;
  refreshPortalNotifications: () => Promise<void>;
}

const NotificationContext = createContext<NotificationContextType | undefined>(undefined);

export const NotificationProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [activeToasts, setActiveToasts] = useState<Notification[]>([]);
  const [daemonStatus, setDaemonStatus] = useState<DaemonStatusData | null>(null);

  const removeToast = useCallback((id: string) => {
    setActiveToasts((prev) => prev.filter((toast) => toast.id !== id));
  }, []);

  const addNotification = useCallback((input: NotificationInput) => {
    const newNotification: Notification = {
      id: Math.random().toString(36).substring(2, 9),
      ...input,
      timestamp: Date.now(),
      read: false,
    };

    setNotifications((prev) => [newNotification, ...prev]);
    setActiveToasts((prev) => [newNotification, ...prev].slice(0, 3)); // Max 3 toasts

    setTimeout(() => {
      removeToast(newNotification.id);
    }, 5000);
  }, [removeToast]);

  // Synchronize notifications with Firebase RTDB backend
  const refreshPortalNotifications = useCallback(async () => {
    try {
      const res = await fetch('/api/notifications/portal?limit=40');
      if (res.ok) {
        const json = await res.json();
        if (json.success && Array.isArray(json.data)) {
          setNotifications(json.data);
        }
      }

      // Also refresh daemon status
      const statusRes = await fetch('/api/notifications/daemon-status');
      if (statusRes.ok) {
        const statusJson = await statusRes.json();
        if (statusJson.success && statusJson.data) {
          setDaemonStatus(statusJson.data);
        }
      }
    } catch (_) {}
  }, []);

  // Poll for multi-device sync every 15 seconds
  useEffect(() => {
    refreshPortalNotifications();
    const interval = setInterval(refreshPortalNotifications, 15000);
    return () => clearInterval(interval);
  }, [refreshPortalNotifications]);

  const markAsRead = useCallback(async (id: string) => {
    setNotifications((prev) =>
      prev.map((notif) => (notif.id === id ? { ...notif, read: true } : notif))
    );
    try {
      await fetch(`/api/notifications/portal/${id}/read`, { method: 'POST' });
    } catch (_) {}
  }, []);

  const clearAll = useCallback(async () => {
    setNotifications([]);
    setActiveToasts([]);
    try {
      await fetch('/api/notifications/portal', { method: 'DELETE' });
    } catch (_) {}
  }, []);

  return (
    <NotificationContext.Provider
      value={{
        notifications,
        activeToasts,
        daemonStatus,
        addNotification,
        removeToast,
        markAsRead,
        clearAll,
        refreshPortalNotifications,
      }}
    >
      {children}
    </NotificationContext.Provider>
  );
};

export const useNotification = () => {
  const context = useContext(NotificationContext);
  if (context === undefined) {
    throw new Error('useNotification must be used within a NotificationProvider');
  }
  return context;
};
