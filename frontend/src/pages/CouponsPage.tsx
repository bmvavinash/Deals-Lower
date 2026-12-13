import React, { useState, useEffect, useMemo } from 'react';
import { couponsAPI } from '../services/api';
import { useNotification } from '../context/NotificationContext';
import './CouponsPage.css';

interface CouponItem {
  id: string;
  source: string;
  store: string;
  platformKey: string;
  title: string;
  description?: string;
  terms?: string;
  couponCode?: string;
  couponType: 'code' | 'clip' | 'deal' | string;
  discountText?: string;
  category?: string;
  url: string;
  affiliateUrl?: string;
  imageUrl?: string;
  price?: number | null;
  originalPrice?: number | null;
  couponPrice?: number | null;
  startDate?: string | null;
  endDate?: string | null;
  isActive: boolean;
  updatedAt?: string;
}

interface CouponMeta {
  totalStored?: number;
  activeCount?: number;
  codeCouponsCount?: number;
  clipCouponsCount?: number;
  lastUpdated?: string;
  sourceCounts?: Record<string, number>;
  byStore?: Record<string, number>;
}

const CouponsPage: React.FC = () => {
  const { addNotification } = useNotification();
  const [coupons, setCoupons] = useState<CouponItem[]>([]);
  const [meta, setMeta] = useState<CouponMeta>({});
  const [loading, setLoading] = useState(true);
  const [extracting, setExtracting] = useState(false);

  const [search, setSearch] = useState('');
  const [storeFilter, setStoreFilter] = useState('all');
  const [typeFilter, setTypeFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<'active' | 'all'>('active');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const fetchCoupons = async () => {
    try {
      setLoading(true);
      const res = await couponsAPI.getAll({
        activeOnly: statusFilter === 'active',
        limit: 500
      });
      const payload = res.data as any;
      if (payload?.success) {
        setCoupons(payload.coupons || []);
        setMeta(payload.meta || {});
      }
    } catch (err: any) {
      addNotification({
        type: 'error',
        page: 'Coupons',
        message: err?.response?.data?.error || 'Failed to fetch coupons',
        source: 'Coupons'
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchCoupons();
  }, [statusFilter]);

  const storesList = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const c of coupons) {
      const s = c.store || 'Other';
      counts[s] = (counts[s] || 0) + 1;
    }
    return Object.entries(counts)
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => ({ name, count }));
  }, [coupons]);

  const filteredCoupons = useMemo(() => {
    const q = search.trim().toLowerCase();
    return coupons.filter((c) => {
      if (storeFilter !== 'all' && (c.store || '').toLowerCase() !== storeFilter.toLowerCase()) {
        return false;
      }
      if (typeFilter !== 'all' && (c.couponType || '').toLowerCase() !== typeFilter) {
        return false;
      }
      if (q) {
        const hay = `${c.title} ${c.store} ${c.couponCode || ''} ${c.discountText || ''} ${c.category || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [coupons, storeFilter, typeFilter, search]);

  const handleExtractNow = async (skipBrowser = false) => {
    try {
      setExtracting(true);
      const res = await couponsAPI.extract({
        sources: 'all',
        skipBrowser,
        notifyTelegram: true,
        sync: true
      });
      const data = res.data as any;
      if (data?.success) {
        addNotification({
          type: 'success',
          page: 'Coupons',
          message: `Extracted ${data.extractedCount || 0} coupons (${data.newlyAddedCount || 0} new)`,
          source: 'Coupons'
        });
        await fetchCoupons();
      } else {
        addNotification({ type: 'error', page: 'Coupons', message: data?.error || 'Extraction failed', source: 'Coupons' });
      }
    } catch (err: any) {
      addNotification({
        type: 'error',
        page: 'Coupons',
        message: err?.response?.data?.error || err?.message || 'Failed to run coupon extraction',
        source: 'Coupons'
      });
    } finally {
      setExtracting(false);
    }
  };

  const handleToggleActive = async (coupon: CouponItem) => {
    try {
      const nextState = !coupon.isActive;
      await couponsAPI.update(coupon.id, { isActive: nextState });
      setCoupons((prev) => prev.map((c) => (c.id === coupon.id ? { ...c, isActive: nextState } : c)));
      addNotification({
        type: 'success',
        page: 'Coupons',
        message: `Coupon ${nextState ? 'activated' : 'disabled'}`,
        source: 'Coupons'
      });
    } catch {
      addNotification({ type: 'error', page: 'Coupons', message: 'Failed to update coupon status', source: 'Coupons' });
    }
  };

  const handleDelete = async (id: string) => {
    if (!window.confirm('Delete this coupon permanently?')) return;
    try {
      await couponsAPI.remove(id);
      setCoupons((prev) => prev.filter((c) => c.id !== id));
      addNotification({ type: 'success', page: 'Coupons', message: 'Coupon deleted', source: 'Coupons' });
    } catch {
      addNotification({ type: 'error', page: 'Coupons', message: 'Failed to delete coupon', source: 'Coupons' });
    }
  };

  const handleCopyCode = (id: string, code: string) => {
    navigator.clipboard?.writeText(code);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1800);
  };

  return (
    <div className="coupons-admin-page">
      <div className="coupons-admin-header">
        <div>
          <h1>🎟️ Coupons & Promo Codes</h1>
          <p className="coupons-subtitle">
            Cuelinks Offers API + Amazon Clip Coupons + Store &amp; Catalog Deals
            {meta.lastUpdated && (
              <span> · Last synced: {new Date(meta.lastUpdated).toLocaleString()}</span>
            )}
          </p>
        </div>
        <div className="coupons-header-actions">
          <button
            className="btn-secondary"
            onClick={() => handleExtractNow(true)}
            disabled={extracting}
            title="Fast sync using Cuelinks API + Catalog DB without launching Chrome"
          >
            ⚡ Quick API Sync
          </button>
          <button
            className="btn-primary"
            onClick={() => handleExtractNow(false)}
            disabled={extracting}
          >
            {extracting ? '⏳ Extracting...' : '🚀 Full Extract (API + Chrome)'}
          </button>
        </div>
      </div>

      {/* Summary Stats */}
      <div className="coupons-stats-grid">
        <div className="coupon-stat-card">
          <span className="stat-label">Active Coupons</span>
          <span className="stat-value">{meta.activeCount ?? coupons.filter((c) => c.isActive).length}</span>
        </div>
        <div className="coupon-stat-card">
          <span className="stat-label">Promo Codes</span>
          <span className="stat-value">{meta.codeCouponsCount ?? coupons.filter((c) => c.couponCode).length}</span>
        </div>
        <div className="coupon-stat-card">
          <span className="stat-label">Amazon Clip Coupons</span>
          <span className="stat-value">{meta.clipCouponsCount ?? coupons.filter((c) => c.couponType === 'clip').length}</span>
        </div>
        <div className="coupon-stat-card">
          <span className="stat-label">Stores Covered</span>
          <span className="stat-value">{storesList.length}</span>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="coupons-filter-bar">
        <input
          type="text"
          className="coupons-search-input"
          placeholder="Search coupons, stores, promo codes..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select value={storeFilter} onChange={(e) => setStoreFilter(e.target.value)} className="coupons-select">
          <option value="all">All Stores ({coupons.length})</option>
          {storesList.map((s) => (
            <option key={s.name} value={s.name}>
              {s.name} ({s.count})
            </option>
          ))}
        </select>
        <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)} className="coupons-select">
          <option value="all">All Types</option>
          <option value="code">🔑 Coupon Codes</option>
          <option value="clip">✂️ Amazon Clip Coupons</option>
          <option value="deal">🏷️ Store Deals</option>
        </select>
        <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as any)} className="coupons-select">
          <option value="active">Active Only</option>
          <option value="all">Include Inactive</option>
        </select>
      </div>

      {loading ? (
        <div className="coupons-loading">Loading coupons...</div>
      ) : filteredCoupons.length === 0 ? (
        <div className="coupons-empty">
          No coupons found matching your filters. Click <strong>Full Extract</strong> or <strong>Quick API Sync</strong> to fetch live coupons!
        </div>
      ) : (
        <div className="coupons-table-wrap">
          <table className="coupons-table">
            <thead>
              <tr>
                <th>Store</th>
                <th>Coupon &amp; Offer</th>
                <th>Code / Type</th>
                <th>Discount</th>
                <th>Category</th>
                <th>Validity</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {filteredCoupons.map((c) => (
                <tr key={c.id} className={!c.isActive ? 'coupon-row-inactive' : ''}>
                  <td>
                    <div className="coupon-store-cell">
                      {c.imageUrl && (
                        <img
                          src={c.imageUrl}
                          alt={c.store}
                          className="coupon-thumb"
                          onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
                        />
                      )}
                      <div>
                        <div className="coupon-store-name">{c.store}</div>
                        <span className="coupon-source-tag">{c.source}</span>
                      </div>
                    </div>
                  </td>
                  <td className="coupon-title-cell">
                    <div className="coupon-title-text">{c.title}</div>
                    {c.description && (
                      <div className="coupon-desc-text">{c.description.slice(0, 120)}</div>
                    )}
                  </td>
                  <td>
                    {c.couponCode ? (
                      <button
                        className="coupon-code-pill"
                        onClick={() => handleCopyCode(c.id, c.couponCode!)}
                        title="Click to copy code"
                      >
                        {copiedId === c.id ? '✓ Copied' : c.couponCode}
                      </button>
                    ) : (
                      <span className="coupon-type-badge">
                        {c.couponType === 'clip' ? '✂️ Clip Coupon' : '🏷️ Auto Offer'}
                      </span>
                    )}
                  </td>
                  <td>
                    <span className="coupon-discount-badge">{c.discountText || 'Special Offer'}</span>
                    {c.couponPrice ? (
                      <div className="coupon-price-sub">Pay ₹{c.couponPrice}{c.price ? ` (was ₹${c.price})` : ''}</div>
                    ) : null}
                  </td>
                  <td>{c.category || 'General'}</td>
                  <td>{c.endDate ? `Till ${c.endDate}` : 'Ongoing'}</td>
                  <td>
                    <button
                      className={`status-pill ${c.isActive ? 'active' : 'inactive'}`}
                      onClick={() => handleToggleActive(c)}
                    >
                      {c.isActive ? 'Active' : 'Disabled'}
                    </button>
                  </td>
                  <td>
                    <div className="coupon-row-actions">
                      <a
                        href={c.affiliateUrl || c.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="btn-link"
                      >
                        Open ↗
                      </a>
                      <button className="btn-danger-sm" onClick={() => handleDelete(c.id)}>
                        Delete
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
  );
};

export default CouponsPage;
