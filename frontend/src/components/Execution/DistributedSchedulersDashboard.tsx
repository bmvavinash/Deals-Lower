import React, { useState, useEffect } from 'react';
import { useQuery } from 'react-query';
import { executionAPI } from '../../services/api';
import './DistributedSchedulersDashboard.css';

export interface ScheduledTask {
  id: string;
  name: string;
  command: string;
  intervalMinutes: number;
  status: 'idle' | 'running';
  enabled: boolean;
  requiresWhatsApp: boolean;
  timeoutMs: number;
  nextRunAt: number;
  countdownSec: number;
  isOverdue: boolean;
  overdueSec: number;
  currentEligibleWorker: 'local' | 'oracle' | 'render' | 'github-actions';
  eligibleWorkerLabel: string;
  primaryRunner: string;
  secondaryRunner?: string;
  fallbackRunner?: string;
  failoverRunner?: string;
  lastRunAt: number;
  lastRunBy: string;
  lastRunType: string;
  lastDurationMs: number;
  lastSuccess: boolean;
  lastError: string | null;
  claimedBy?: string | null;
  claimedType?: string | null;
  claimedHost?: string | null;
  claimedAt?: number | null;
  claimLatencyMs?: number;
  elapsedMs?: number;
}

export interface WorkerNode {
  type: string;
  name: string;
  hostname: string;
  isAlive: boolean;
  lastPingAgoSec: number | null;
  lastPingTime: string | null;
  pid?: number;
  role?: string;
  tier: string;
}

export interface PastExecution {
  id: string;
  taskId: string;
  name: string;
  command: string;
  executedBy: string;
  daemonType: string;
  hostname: string;
  durationMs: number;
  success: boolean;
  error?: string | null;
  timestamp: number;
  completedAt: string;
}

export interface ScheduledTasksOverview {
  tasks: ScheduledTask[];
  upcoming: ScheduledTask[];
  current: ScheduledTask[];
  past: PastExecution[];
  workers: {
    local?: WorkerNode;
    oracle?: WorkerNode;
    githubActions?: WorkerNode;
  };
}

interface Props {
  autoRefresh?: boolean;
}

const formatSeconds = (totalSec: number) => {
  if (totalSec <= 0) return 'Due Now';
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return `${mins}m ${secs.toString().padStart(2, '0')}s`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${remMins}m ${secs.toString().padStart(2, '0')}s`;
};

const formatDuration = (ms?: number) => {
  if (!ms || ms <= 0) return '< 1s';
  if (ms < 1000) return `${ms}ms`;
  const secs = Math.floor(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  return `${mins}m ${remSecs}s`;
};

const formatRelativeTime = (timestamp?: number | string) => {
  if (!timestamp) return 'Never';
  const time = typeof timestamp === 'string' ? new Date(timestamp).getTime() : timestamp;
  if (!time || time <= 0) return 'Never';
  const diffSec = Math.floor((Date.now() - time) / 1000);
  if (diffSec < 10) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  return new Date(time).toLocaleDateString();
};

const getTaskIcon = (taskId: string) => {
  switch (taskId) {
    case 'slot_deals_notifier':
      return '🔔';
    case 'bulk_updates':
      return '📦';
    case 'banners_extraction':
      return '🎨';
    case 'telegram_bot':
      return '📱';
    case 'stale_db_updates':
      return '🔄';
    case 'amazon_promo_cards':
      return '🏷️';
    case 'favorites_service':
      return '❤️';
    default:
      return '⚙️';
  }
};

const getWorkerBadgeClass = (daemonType?: string | null) => {
  const type = (daemonType || '').toLowerCase();
  if (type.includes('oracle')) return 'worker-badge-oracle';
  if (type.includes('local')) return 'worker-badge-local';
  if (type.includes('render')) return 'worker-badge-render';
  if (type.includes('github') || type.includes('gha')) return 'worker-badge-gha';
  return 'worker-badge-default';
};

const getWorkerLabel = (daemonType?: string | null, executedBy?: string | null) => {
  const type = (daemonType || '').toLowerCase();
  const by = executedBy || '';
  if (type.includes('oracle') || by.includes('oracle')) {
    return '☁️ ORACLE CLOUD';
  }
  if (type.includes('local') || by.includes('local')) {
    return '💻 LOCAL PC';
  }
  if (type.includes('render') || by.includes('render')) {
    return '🌐 RENDER CLOUD';
  }
  if (type.includes('github') || type.includes('gha') || by.includes('gha')) {
    return '🐙 GITHUB ACTIONS';
  }
  return '⚡ RUNNER';
};

export const DistributedSchedulersDashboard: React.FC<Props> = ({ autoRefresh = true }) => {
  const [triggeringTask, setTriggeringTask] = useState<string | null>(null);
  const [togglingTask, setTogglingTask] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<{ message: string; type: 'success' | 'error' } | null>(null);
  const [activeTab, setActiveTab] = useState<'upcoming' | 'past' | 'all'>('upcoming');

  const { data: response, refetch, isFetching } = useQuery(
    'distributed-scheduled-tasks',
    () => executionAPI.getScheduledTasks().then(res => (res.data as any)?.data as ScheduledTasksOverview),
    {
      refetchInterval: autoRefresh ? 4000 : false,
      staleTime: 2000
    }
  );

  const overview = response;
  const workers = overview?.workers;
  const currentRunning = overview?.current || [];
  const upcomingTasks = overview?.upcoming || [];
  const pastExecutions = overview?.past || [];
  const allTasks = overview?.tasks || [];

  const handleTriggerNow = async (taskId: string, name: string) => {
    try {
      setTriggeringTask(taskId);
      setActionNotice(null);
      const res = await executionAPI.triggerScheduledTask(taskId);
      if ((res.data as any)?.success) {
        setActionNotice({
          message: `⚡ "${name}" triggered immediately! Active worker will claim it within 10-20 seconds.`,
          type: 'success'
        });
        refetch();
      } else {
        throw new Error((res.data as any)?.error || 'Trigger failed');
      }
    } catch (err: any) {
      setActionNotice({
        message: `Failed to trigger task: ${err.message}`,
        type: 'error'
      });
    } finally {
      setTriggeringTask(null);
      setTimeout(() => setActionNotice(null), 6000);
    }
  };

  const handleToggleTask = async (taskId: string) => {
    try {
      setTogglingTask(taskId);
      setActionNotice(null);
      const res = await executionAPI.toggleScheduledTask(taskId);
      if ((res.data as any)?.success) {
        const isEnabled = (res.data as any)?.enabled;
        setActionNotice({
          message: `Task is now ${isEnabled ? 'Enabled ▶️' : 'Paused ⏸️'}.`,
          type: 'success'
        });
        refetch();
      }
    } catch (err: any) {
      setActionNotice({
        message: `Failed to toggle task: ${err.message}`,
        type: 'error'
      });
    } finally {
      setTogglingTask(null);
      setTimeout(() => setActionNotice(null), 5000);
    }
  };

  return (
    <div className="distributed-schedulers-container">
      {/* Header with Fleet Status Bar */}
      <div className="schedulers-fleet-header">
        <div className="fleet-title-group">
          <h2>⏱️ Distributed Priority Schedulers (Multi-Tier Failover)</h2>
          <span className="fleet-subtitle">
            Database-backed autonomous routines in Firebase RTDB (<code>/scheduledTasks</code>).
          </span>
        </div>

        <div className="fleet-controls">
          <button 
            className="refresh-btn" 
            onClick={() => refetch()} 
            disabled={isFetching}
            title="Refresh distributed scheduler state"
          >
            {isFetching ? '🔄 Updating...' : '🔄 Refresh'}
          </button>
        </div>
      </div>

      {/* Fleet Workers Multi-Tier Badges */}
      <div className="worker-nodes-grid">
        {/* Local PC Worker */}
        <div className={`worker-node-card ${workers?.local?.isAlive ? 'online' : 'offline'}`}>
          <div className="worker-node-top">
            <span className="node-icon">💻</span>
            <div className="node-info">
              <span className="node-title">Local Daemon (Primary)</span>
              <span className="node-host">{workers?.local?.hostname || 'Lenovo-PC'}</span>
            </div>
            <span className={`node-status-pill ${workers?.local?.isAlive ? 'alive' : 'dead'}`}>
              <span className="node-dot"></span>
              {workers?.local?.isAlive ? 'TIER 1 (0m delay)' : 'OFFLINE'}
            </span>
          </div>
          <div className="worker-node-bottom">
            <span>Role: <strong>{workers?.local?.role || 'all'}</strong></span>
            <span>PID: <strong>{workers?.local?.pid || 'N/A'}</strong></span>
            <span>Ping: <strong>{workers?.local?.lastPingAgoSec !== null ? `${workers?.local?.lastPingAgoSec}s ago` : 'N/A'}</strong></span>
          </div>
        </div>

        {/* Oracle Cloud VM Worker */}
        <div className={`worker-node-card ${workers?.oracle?.isAlive ? 'online' : 'offline'}`}>
          <div className="worker-node-top">
            <span className="node-icon">☁️</span>
            <div className="node-info">
              <span className="node-title">Oracle Cloud VM (24/7 Worker)</span>
              <span className="node-host">{workers?.oracle?.hostname || 'deals-backend-instance'}</span>
            </div>
            <span className={`node-status-pill ${workers?.oracle?.isAlive ? 'alive' : 'dead'}`}>
              <span className="node-dot"></span>
              {workers?.oracle?.isAlive ? 'TIER 2 (1.5m delay)' : 'OFFLINE'}
            </span>
          </div>
          <div className="worker-node-bottom">
            <span>IP: <strong>140.245.249.227</strong></span>
            <span>PID: <strong>{workers?.oracle?.pid || 'N/A'}</strong></span>
            <span>Ping: <strong>{workers?.oracle?.lastPingAgoSec !== null ? `${workers?.oracle?.lastPingAgoSec}s ago` : 'N/A'}</strong></span>
          </div>
        </div>

        {/* Render Cloud API Gateway */}
        <div className="worker-node-card online gha-node-card">
          <div className="worker-node-top">
            <span className="node-icon">🌐</span>
            <div className="node-info">
              <span className="node-title">Render Cloud / API Gateway</span>
              <span className="node-host">Production API & Cron Router</span>
            </div>
            <span className="node-status-pill alive">
              <span className="node-dot"></span>
              TIER 3 (5m fallback)
            </span>
          </div>
          <div className="worker-node-bottom">
            <span>Role: <strong>API Gateway / Health Keeper</strong></span>
          </div>
        </div>
      </div>

      {/* Action Notification Banner */}
      {actionNotice && (
        <div className={`action-notice-banner ${actionNotice.type}`}>
          {actionNotice.message}
        </div>
      )}

      {/* CURRENT RUNNING EXECUTIONS SECTION */}
      <div className="scheduler-section current-section">
        <div className="section-title-row">
          <h3>⚡ Currently Executing Schedulers</h3>
          <span className="badge-count">{currentRunning.length} Active</span>
        </div>

        {currentRunning.length > 0 ? (
          <div className="current-tasks-list">
            {currentRunning.map(task => (
              <div key={task.id} className="running-task-card">
                <div className="running-header">
                  <div className="running-name-group">
                    <span className="running-pulse-dot"></span>
                    <span className="running-icon">{getTaskIcon(task.id)}</span>
                    <span className="running-title">{task.name}</span>
                  </div>
                  <span className={`worker-tag ${getWorkerBadgeClass(task.claimedType || task.claimedBy)}`}>
                    {getWorkerLabel(task.claimedType, task.claimedBy)}
                  </span>
                </div>

                <div className="running-details-grid">
                  <div className="running-detail-item">
                    <span className="d-label">Executing Worker:</span>
                    <span className="d-val worker-code-val"><code>{task.claimedBy || 'Worker'}</code></span>
                  </div>
                  <div className="running-detail-item">
                    <span className="d-label">Host Machine:</span>
                    <span className="d-val host-val">{task.claimedHost || 'Host'}</span>
                  </div>
                  <div className="running-detail-item">
                    <span className="d-label">Elapsed Time:</span>
                    <span className="d-val elapsed-val">{formatDuration(task.elapsedMs)}</span>
                  </div>
                  <div className="running-detail-item">
                    <span className="d-label">Claim Latency:</span>
                    <span className="d-val latency-val">+{Math.round((task.claimLatencyMs || 0) / 1000)}s from scheduled</span>
                  </div>
                  <div className="running-detail-item full-width">
                    <span className="d-label">Active Command:</span>
                    <span className="d-val cmd-val"><code>{task.command}</code></span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="idle-scheduler-bar">
            <span className="idle-check-icon">🟢</span>
            <div className="idle-text">
              <strong>All Distributed Schedulers Idle.</strong>
              <span> System is standby and healthy. Tasks will trigger automatically according to schedule.</span>
            </div>
          </div>
        )}
      </div>

      {/* TABS: UPCOMING VS PAST RUNS */}
      <div className="scheduler-section tabs-section">
        <div className="section-tabs-header">
          <div className="tabs-list">
            <button 
              className={`tab-btn ${activeTab === 'upcoming' ? 'active' : ''}`}
              onClick={() => setActiveTab('upcoming')}
            >
              ⏳ Upcoming Schedulers ({upcomingTasks.length})
            </button>
            <button 
              className={`tab-btn ${activeTab === 'past' ? 'active' : ''}`}
              onClick={() => setActiveTab('past')}
            >
              📜 Past Executions History ({pastExecutions.length})
            </button>
            <button 
              className={`tab-btn ${activeTab === 'all' ? 'active' : ''}`}
              onClick={() => setActiveTab('all')}
            >
              ⚙️ All Scheduled Routines ({allTasks.length})
            </button>
          </div>
        </div>

        {/* UPCOMING SCHEDULERS VIEW */}
        {activeTab === 'upcoming' && (
          <div className="upcoming-tasks-grid">
            {upcomingTasks.map(task => {
              const countdown = task.countdownSec;
              const isUrgent = countdown <= 120;
              const isReady = countdown <= 0;

              return (
                <div key={task.id} className={`upcoming-task-card ${isReady ? 'ready' : isUrgent ? 'urgent' : ''}`}>
                  <div className="card-top-row">
                    <div className="task-name-icon">
                      <span className="task-emoji">{getTaskIcon(task.id)}</span>
                      <div>
                        <h4 className="task-title">{task.name}</h4>
                        <span className="task-interval-badge">Every {task.intervalMinutes} mins</span>
                      </div>
                    </div>
                    <div className="task-countdown-box">
                      <span className="countdown-label">Next Run In</span>
                      <span className={`countdown-timer ${isReady ? 'ready' : isUrgent ? 'urgent' : ''}`}>
                        {formatSeconds(countdown)}
                      </span>
                    </div>
                  </div>

                  <div className="task-routing-info">
                    <div className="routing-row">
                      <span className="r-label">Eligible Worker:</span>
                      <span className={`r-val worker-tag ${getWorkerBadgeClass(task.currentEligibleWorker)}`}>
                        {task.eligibleWorkerLabel}
                      </span>
                    </div>
                    <div className="routing-row">
                      <span className="r-label">Scheduled For:</span>
                      <span className="r-val">{new Date(task.nextRunAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
                    </div>
                    <div className="routing-row">
                      <span className="r-label">Last Executed:</span>
                      <span className="r-val">{formatRelativeTime(task.lastRunAt)} by {getWorkerLabel(task.lastRunType, task.lastRunBy)}</span>
                    </div>
                  </div>

                  <div className="task-actions-row">
                    <button
                      className="btn-trigger-now"
                      onClick={() => handleTriggerNow(task.id, task.name)}
                      disabled={triggeringTask === task.id || task.status === 'running'}
                      title="Trigger immediately right now"
                    >
                      {triggeringTask === task.id ? '⚡ Scheduling...' : '⚡ Run Now'}
                    </button>
                    <button
                      className={`btn-toggle-task ${task.enabled ? 'pause' : 'resume'}`}
                      onClick={() => handleToggleTask(task.id)}
                      disabled={togglingTask === task.id}
                      title={task.enabled ? 'Pause task schedule' : 'Resume task schedule'}
                    >
                      {task.enabled ? '⏸️ Pause' : '▶️ Resume'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* PAST EXECUTIONS HISTORY VIEW */}
        {activeTab === 'past' && (
          <div className="past-executions-wrapper">
            {pastExecutions.length > 0 ? (
              <table className="past-history-table">
                <thead>
                  <tr>
                    <th>Executed At</th>
                    <th>Task Routine</th>
                    <th>Worker Tier</th>
                    <th>Executor Identity</th>
                    <th>Duration</th>
                    <th>Result</th>
                  </tr>
                </thead>
                <tbody>
                  {pastExecutions.map(run => (
                    <tr key={run.id} className={`history-row ${run.success ? 'success' : 'failed'}`}>
                      <td className="time-cell">
                        <span className="rel-time">{formatRelativeTime(run.timestamp)}</span>
                        <span className="abs-time">{new Date(run.timestamp).toLocaleTimeString()}</span>
                      </td>
                      <td className="task-cell">
                        <span className="cell-icon">{getTaskIcon(run.taskId)}</span>
                        <strong>{run.name}</strong>
                      </td>
                      <td className="worker-tier-cell">
                        <span className={`worker-tag ${getWorkerBadgeClass(run.daemonType || run.executedBy)}`}>
                          {getWorkerLabel(run.daemonType, run.executedBy)}
                        </span>
                      </td>
                      <td className="executor-cell">
                        <code>{run.executedBy}</code>
                      </td>
                      <td className="duration-cell">
                        {formatDuration(run.durationMs)}
                      </td>
                      <td className="status-cell">
                        {run.success ? (
                          <span className="status-pill success">✅ Success</span>
                        ) : (
                          <span className="status-pill failed" title={run.error || 'Execution failed'}>
                            ❌ Failed
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <div className="no-history-box">
                <span>📂</span>
                <p>No past executions recorded yet. Completed runs will appear here automatically.</p>
              </div>
            )}
          </div>
        )}

        {/* ALL ROUTINES VIEW */}
        {activeTab === 'all' && (
          <div className="all-routines-table-wrapper">
            <table className="all-routines-table">
              <thead>
                <tr>
                  <th>Routine</th>
                  <th>Interval</th>
                  <th>Priority Delay Chain</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {allTasks.map(t => (
                  <tr key={t.id}>
                    <td>
                      <div className="routine-name-col">
                        <span className="task-emoji">{getTaskIcon(t.id)}</span>
                        <div>
                          <strong>{t.name}</strong>
                          <span className="routine-cmd"><code>{t.command}</code></span>
                        </div>
                      </div>
                    </td>
                    <td>
                      <span className="interval-pill">Every {t.intervalMinutes} mins</span>
                    </td>
                    <td>
                      <div className="priority-chain-pills">
                        <span className="chain-step local">1. Local [0m]</span>
                        <span className="chain-step gha">2. GHA [3-5m]</span>
                        <span className="chain-step oracle">3. Oracle [6-10m]</span>
                      </div>
                    </td>
                    <td>
                      <span className={`status-pill ${t.status === 'running' ? 'running' : t.enabled ? 'idle' : 'paused'}`}>
                        {t.status === 'running' ? '⚡ RUNNING' : t.enabled ? 'ACTIVE' : 'PAUSED'}
                      </span>
                    </td>
                    <td>
                      <div className="actions-cell-btns">
                        <button 
                          className="btn-trigger-sm"
                          onClick={() => handleTriggerNow(t.id, t.name)}
                          disabled={triggeringTask === t.id}
                        >
                          ⚡ Run
                        </button>
                        <button 
                          className="btn-toggle-sm"
                          onClick={() => handleToggleTask(t.id)}
                          disabled={togglingTask === t.id}
                        >
                          {t.enabled ? 'Pause' : 'Resume'}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};

export default DistributedSchedulersDashboard;