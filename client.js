/**
 * 多模型路由 · Client 半边
 *
 * 两个入口：
 *   1. 会话区右上：直连｜极速｜标准｜经济（档位切换）
 *   2. 输入框上方：● 主控模型 +N · 128 tok/s（运行条，空闲隐藏）
 *
 * 状态全部来自宿主 `/mm-router/api/*` 的同源代理；前端不保存任何持久状态。
 * 多窗口靠 `/mm-router/events` 的 SSE 同步，断线时降级为轮询。
 */
window.__ModuleLoader__.load({
  id: 'dsh-multi-model-router',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    // 下拉菜单挂到 body，避开顶栏裁剪；没有 react-dom 时退化为就地渲染。
    let ReactDOM = null;
    try { ReactDOM = require('react-dom'); } catch { ReactDOM = null; }

    const API = '/mm-router/api';
    const EVENTS = '/mm-router/events';
    const GEARS = ['direct', 'turbo', 'standard', 'economy'];

    const STR = {
      zh: {
        gear: '调度档位',
        direct: '直连',
        turbo: '极速',
        standard: '标准',
        economy: '经济',
        directHint: '关闭路由，使用当前选中的模型；硬闸门仍会拦截不具备的能力',
        turboHint: '多模型 + 双模型竞速 + 只跑测试',
        standardHint: '多模型 + 按改动评审',
        economyHint: '单路串行 + 强制缓存',
        running: '运行中',
        total: '总速度',
        console: '控制台',
        unavailable: '路由内核未连接',
        setFailed: '档位切换失败',
      },
      en: {
        gear: 'Routing gear',
        direct: 'Direct',
        turbo: 'Turbo',
        standard: 'Standard',
        economy: 'Economy',
        directHint: 'Routing off, use the selected model; hard gates still block unsupported capabilities',
        turboHint: 'Multi-model + race + tests only',
        standardHint: 'Multi-model + targeted review',
        economyHint: 'Single worker + forced cache',
        running: 'Running',
        total: 'total speed',
        console: 'Console',
        unavailable: 'Router kernel unavailable',
        setFailed: 'Could not switch gear',
      },
    };

    function tr(locale, key) {
      const dict = STR[locale] || STR.zh;
      return dict[key] !== undefined ? dict[key] : (STR.zh[key] !== undefined ? STR.zh[key] : key);
    }

    function useLocale() {
      function svc() {
        try { return ctxLocale(); } catch { return null; }
      }
      // ctx 在闭包里由 apply 提供；这里用模块级引用，避免每个组件重复取
      function ctxLocale() {
        return typeof localeRef !== 'undefined' ? localeRef : null;
      }
      const subscribe = (notify) => {
        const s = svc();
        if (s && typeof s.subscribe === 'function') return s.subscribe(notify);
        return () => {};
      };
      const getSnapshot = () => {
        const s = svc();
        const active = s && typeof s.getLocale === 'function' ? s.getLocale().active : '';
        if (active === 'zh' || active === 'en') return active;
        if (typeof document !== 'undefined' && document.documentElement) {
          return String(document.documentElement.lang || '').indexOf('zh') === 0 ? 'zh' : 'en';
        }
        return 'zh';
      };
      return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    }

    let localeRef = null;
    let disposeStyles = null;

    /* 全局只有一个弹窗；按钮挂在 shell.overlay，保证在屏幕正中且不被头部裁剪。 */
    let modalState = { open: false, message: '', onOk: null };
    const modalListeners = new Set();
    function emitModal() {
      for (const fn of modalListeners) { try { fn(); } catch { /* ignore */ } }
    }
    function showModal(message, onOk) {
      modalState = { open: true, message, onOk };
      emitModal();
    }
    function closeModal() {
      modalState = { open: false, message: '', onOk: null };
      emitModal();
    }

    function ensureStyles() {
      if (typeof document === 'undefined') return () => {};
      const css = [
        '.mmr-gear{display:inline-flex;align-items:center;gap:0;vertical-align:middle;user-select:none;-webkit-app-region:no-drag}',
        '.mmr-btn,.mmr-status,.mmr-warn,.mmr-console-link,.mmr-alert,.mmr-alert-go,.mmr-alert-close,.mmr-modal-mask,.mmr-modal-ok{-webkit-app-region:no-drag}',
        '.mmr-seg{display:inline-flex;align-items:center;border:1px solid var(--dsw-alias-border-l1);border-radius:9px;padding:2px;background:var(--dsw-alias-bg-layer-2);gap:1px}',
        '.mmr-mode-btn{-webkit-appearance:none;appearance:none}',
        '.mmr-menu-mask{position:fixed;inset:0;z-index:2147483000}',
        '.mmr-menu{background:var(--dsw-alias-bg-overlay,#fff);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;box-shadow:0 16px 40px rgba(15,23,42,.18),0 2px 8px rgba(15,23,42,.08);padding:5px;animation:mmr-menu-in .12s ease-out}',
        '@keyframes mmr-menu-in{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}',
        '.mmr-menu-item{display:flex;align-items:flex-start;gap:8px;width:100%;text-align:left;border:0;background:transparent;border-radius:8px;padding:8px 9px;cursor:pointer;font:inherit;color:var(--dsw-alias-label-primary)}',
        '.mmr-menu-item:hover{background:var(--dsw-alias-bg-layer-1)}',
        '.mmr-menu-item.on{background:var(--dsw-alias-bg-layer-1)}',
        '.mmr-menu-dot{width:6px;height:6px;border-radius:50%;margin-top:5px;flex:none;background:var(--dsw-alias-border-l2)}',
        '.mmr-menu-item.on .mmr-menu-dot{background:var(--dsw-alias-brand-primary)}',
        '.mmr-menu-text b{display:block;font-size:12px;font-weight:600;line-height:1.25}',
        '.mmr-menu-text small{display:block;font-size:10.5px;line-height:1.3;color:var(--dsw-alias-label-secondary);margin-top:1px}',
        '.mmr-sched{display:flex;flex-direction:column;gap:10px;height:100%;min-height:0;padding:14px 16px;overflow:hidden;box-sizing:border-box}',
        '.mmr-sched-top{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
        '.mmr-sched-modes,.mmr-sched-gears{display:inline-flex;gap:4px;padding:3px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}',
        '.mmr-sched-pill{border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;font-weight:600;padding:5px 10px;border-radius:7px;cursor:pointer}',
        '.mmr-sched-pill:hover{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}',
        '.mmr-sched-pill.on{background:var(--dsw-alias-brand-primary);color:#fff}',
        '.mmr-sched-status{font-size:11.5px;color:var(--dsw-alias-label-secondary);display:flex;gap:6px;align-items:center;flex-wrap:wrap}',
        '.mmr-sched-link{border:0;background:transparent;color:var(--dsw-alias-state-error-primary);cursor:pointer;font:inherit;font-size:11.5px;text-decoration:underline}',
        '.mmr-sched-card{border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:10px 12px;background:var(--dsw-alias-bg-layer-1)}',
        '.mmr-sched-card-title{font-size:12px;font-weight:650;margin-bottom:4px}',
        '.mmr-sched-card-body{font-size:11.5px;color:var(--dsw-alias-label-secondary);line-height:1.5;max-height:96px;overflow:auto}',
        '.mmr-sched-card-note{font-size:10.5px;color:var(--dsw-alias-label-tertiary);line-height:1.4;margin-top:4px}',
        '.mmr-sched-card-actions{display:flex;gap:8px;margin-top:8px}',
        '.mmr-sched-feed{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:6px;padding:2px 2px 12px}',
        '.mmr-sched-row{display:flex;gap:8px;align-items:baseline;font-size:11.5px;line-height:1.45}',
        '.mmr-sched-who{flex:none;min-width:44px;color:var(--dsw-alias-label-tertiary);font-weight:600}',
        '.mmr-sched-text{flex:1;min-width:0;color:var(--dsw-alias-label-primary);word-break:break-word}',
        '.mmr-sched-time{flex:none;color:var(--dsw-alias-label-tertiary);font-size:10px}',
        '.mmr-sched-row.stage .mmr-sched-who{color:var(--dsw-alias-brand-primary)}',
        '.mmr-sched-row.model .mmr-sched-who{color:#7c5cff}',
        '.mmr-sched-row.bad .mmr-sched-who{color:var(--dsw-alias-state-error-primary)}',
        '.mmr-sched-row.ok .mmr-sched-text{color:var(--dsw-alias-state-success-primary)}',
        '.mmr-sched-row.bad .mmr-sched-text{color:var(--dsw-alias-state-error-primary)}',
        '.mmr-sched-empty{margin:auto;color:var(--dsw-alias-label-tertiary);font-size:12px}',
        '.mmr-sched-prompt{font-size:11px;color:var(--dsw-alias-label-secondary)}',
        '.mmr-sched-prompt summary{cursor:pointer;font-weight:600;color:var(--dsw-alias-label-tertiary);outline:none}',
        '.mmr-sched-prompt-body{margin:6px 0 0;padding:8px 10px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;white-space:pre-wrap;word-break:break-word;line-height:1.55;font-size:10.5px;max-height:180px;overflow:auto}',
        'body.mmr-sched-on [data-composer-dock],body.mmr-sched-on [data-composer-seat],body.mmr-sched-on [data-composer-card]{display:none!important}',
        '.mmr-sched-ro{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
        '.mmr-sched-ro-value{color:var(--dsw-alias-label-primary);font-weight:650}',
        '.mmr-sched-sep{opacity:.5}',
        '.mmr-sched-hint{font-size:10.5px;color:var(--dsw-alias-label-tertiary)}',
        '.mmr-mode-wrap{position:relative;display:inline-flex}',
        '.mmr-caret{display:inline-block;margin-left:4px;font-size:9px;opacity:.75;transform:translateY(-1px)}',
        '.mmr-menu{position:absolute;top:calc(100% + 6px);left:0;z-index:60;min-width:172px;padding:4px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-overlay,#fff);box-shadow:0 10px 28px rgba(15,23,42,.16),0 2px 6px rgba(15,23,42,.06)}',
        '.mmr-menu-item{display:block;width:100%;text-align:left;border:0;background:transparent;border-radius:7px;padding:7px 8px;cursor:pointer;font:inherit;color:var(--dsw-alias-label-primary)}',
        '.mmr-menu-item:hover{background:var(--dsw-alias-bg-layer-1)}',
        '.mmr-menu-item.on{background:var(--dsw-alias-brand-primary);color:#fff}',
        '.mmr-menu-item b{display:block;font-size:12px;font-weight:600;line-height:1.2}',
        '.mmr-menu-item small{display:block;font-size:10.5px;line-height:1.3;opacity:.7;margin-top:1px}',
        '.mmr-btn{border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;font-weight:600;line-height:1;padding:5px 8px;border-radius:6px;cursor:pointer;white-space:nowrap;transition:background .12s,color .12s}',
        '.mmr-btn:hover{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}',
        '.mmr-btn.on{background:var(--dsw-alias-brand-primary);color:#fff;box-shadow:0 1px 2px rgba(15,23,42,.18)}',
        '.mmr-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
        '.mmr-btn:disabled{opacity:.4;cursor:not-allowed;filter:grayscale(1)}',
        '.mmr-status.transitioning .mmr-dot{background:var(--dsw-alias-state-warn-primary);animation:mmr-pulse 1s ease-in-out infinite}',
        '.mmr-dock-status{width:100%;display:flex;justify-content:center;pointer-events:none;margin:0 0 8px}',
        '.mmr-status-card{pointer-events:auto;width:min(460px,100%);border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay,#fff);border-radius:14px;box-shadow:0 10px 30px rgba(15,23,42,.10),0 2px 6px rgba(15,23,42,.04);padding:11px 12px 10px;color:var(--dsw-alias-label-primary);animation:mmr-card-in .16s ease-out}',
        '@keyframes mmr-card-in{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}',
        '.mmr-status-head{display:flex;align-items:flex-start;gap:9px}',
        '.mmr-spinner{width:14px;height:14px;border-radius:50%;border:2px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-brand-primary);flex:none;margin-top:1px}',
        '.mmr-spinner.on{animation:mmr-spin .9s linear infinite}',
        '.mmr-spinner.ready{border-color:var(--dsw-alias-state-success-primary)}',
        '@keyframes mmr-spin{to{transform:rotate(360deg)}}',
        '.mmr-status-heading{flex:1;min-width:0}',
        '.mmr-status-title{font-size:12.5px;font-weight:650;line-height:1.25;color:var(--dsw-alias-label-primary)}',
        '.mmr-status-sub{font-size:11px;line-height:1.35;color:var(--dsw-alias-label-secondary);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
        '.mmr-lock{flex:none;font-size:10.5px;line-height:1.2;color:var(--dsw-alias-state-warn-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-state-warn-primary);border-radius:999px;padding:3px 7px;white-space:nowrap}',
        '.mmr-model-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;margin-top:9px}',
        '.mmr-model-chip{display:flex;align-items:center;gap:6px;min-width:0;padding:6px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:9px;background:var(--dsw-alias-bg-layer-1);font-size:11px}',
        '.mmr-chip-dot{width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary)}',
        '.mmr-model-chip.warming .mmr-chip-dot{background:var(--dsw-alias-state-warn-primary);animation:mmr-pulse 1.1s ease-in-out infinite}',
        '.mmr-model-chip.ready .mmr-chip-dot{background:var(--dsw-alias-state-success-primary)}',
        '.mmr-model-chip.error .mmr-chip-dot{background:var(--dsw-alias-state-error-primary)}',
        '.mmr-model-chip.active .mmr-chip-dot{background:var(--dsw-alias-brand-primary);animation:mmr-pulse 1.2s ease-in-out infinite}',
        '.mmr-chip-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary)}',
        '.mmr-chip-state{flex:none;color:var(--dsw-alias-label-secondary);font-size:10.5px}',
        '.mmr-progress{height:3px;background:var(--dsw-alias-bg-layer-1);border-radius:999px;overflow:hidden;margin-top:9px}',
        '.mmr-progress i{display:block;height:100%;background:var(--dsw-alias-brand-primary);border-radius:inherit;transition:width .25s ease}',
        '.mmr-divider{width:1px;height:14px;background:var(--dsw-alias-border-l2);margin:0 4px;flex:none}',
        '.mmr-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-success-primary);flex:none;animation:mmr-pulse 1.5s ease-in-out infinite}',
        '@keyframes mmr-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.82)}}',
        '.mmr-plus{color:var(--dsw-alias-brand-primary);font-weight:700}',
        '.mmr-sep{opacity:.55}',
        '.mmr-err{color:var(--dsw-alias-state-error-primary);font-size:11px;padding:3px 6px;border:1px dashed var(--dsw-alias-border-l1);border-radius:6px;max-width:260px;overflow:hidden;text-overflow:ellipsis}',
        '.mmr-status{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);border-radius:999px;padding:3px 8px;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap;max-width:270px}',
        '.mmr-status .mmr-dot{width:6px;height:6px}',
        '.mmr-status.idle .mmr-dot{background:var(--dsw-alias-label-tertiary);animation:none;opacity:.7}',
        '.mmr-status.idle{opacity:.85}',
        '.mmr-status-main{color:var(--dsw-alias-label-primary);font-weight:650;max-width:140px;overflow:hidden;text-overflow:ellipsis}',
        '.mmr-status-count{color:var(--dsw-alias-label-secondary);font-weight:600;white-space:nowrap}',
        '.mmr-status-speed{font-variant-numeric:tabular-nums;font-weight:600;color:var(--dsw-alias-label-primary)}',
        '.mmr-status-total{opacity:.7}',
        '.mmr-console-link{display:inline-flex;align-items:center;gap:4px;font-size:11.5px;font-weight:600;color:var(--dsw-alias-brand-primary);border:1px solid transparent;border-radius:6px;padding:3px 6px;white-space:nowrap;text-decoration:none;background:transparent;cursor:pointer;font-family:inherit;line-height:1.2}',
        '.mmr-console-link:hover{background:var(--dsw-alias-bg-layer-2);text-decoration:none}',
        '.mmr-console-ico{font-size:12px;line-height:1}',
        '.mmr-warn{display:inline-flex;align-items:center;gap:4px;border:1px solid var(--dsw-alias-state-warn-primary);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-warn-primary);border-radius:999px;padding:3px 8px;font:inherit;font-size:11px;font-weight:650;cursor:pointer;white-space:nowrap;line-height:1.2;margin-left:6px}',
        '.mmr-warn:hover{background:var(--dsw-alias-bg-layer-1)}',
        '.mmr-alert{display:flex;align-items:center;gap:8px;width:100%;padding:7px 10px;border:1px solid var(--dsw-alias-state-warn-primary);background:var(--dsw-alias-bg-layer-2);border-radius:10px;font-size:12px;color:var(--dsw-alias-label-primary);margin-bottom:6px}',
        '.mmr-alert-ico{flex:none}',
        '.mmr-alert-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary)}',
        '.mmr-alert-go,.mmr-alert-close{border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-primary);border-radius:6px;padding:2px 7px;font:inherit;font-size:11.5px;cursor:pointer;flex:none}',
        '.mmr-alert-go:hover,.mmr-alert-close:hover{background:var(--dsw-alias-bg-layer-1)}',
        '.mmr-modal-mask{position:fixed;inset:0;z-index:9999;background:rgba(15,23,42,.48);display:flex;align-items:center;justify-content:center;padding:20px}',
        '.mmr-modal{width:min(460px,100%);background:var(--dsw-alias-bg-overlay,#fff);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:14px;box-shadow:0 24px 70px rgba(15,23,42,.35);padding:20px 22px;font-size:14px;line-height:1.65;text-align:left}',
        '.mmr-modal-title{font-size:16px;font-weight:700;margin-bottom:8px}',
        '.mmr-modal-body{color:var(--dsw-alias-label-secondary);white-space:pre-wrap}',
        '.mmr-modal-actions{display:flex;justify-content:flex-end;margin-top:18px}',
        '.mmr-modal-ok{border:1px solid var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary);color:#fff;border-radius:8px;padding:7px 20px;font:inherit;font-size:13px;font-weight:600;cursor:pointer}',
        '.mmr-modal-ok:hover{opacity:.9}',
      ].join('\n');
      const el = document.createElement('style');
      el.setAttribute('data-multi-model-router', '');
      el.textContent = css;
      document.head.appendChild(el);
      return () => { try { el.remove(); } catch { /* ignore */ } };
    }

    function fetchState(sessionId) {
      return fetch(`${API}/state?session=${encodeURIComponent(sessionId)}&_=${Date.now()}`, {
        cache: 'no-store',
        headers: { accept: 'application/json' },
      }).then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      });
    }

    function setGear(sessionId, gear) {
      return fetch(`${API}/gear`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sessionId, gear }),
      }).then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        return d;
      });
    }

    function setMode(sessionId, mode) {
      return fetch(`${API}/mode`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sessionId, mode }),
      }).then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        return d;
      });
    }

    function noModelsAlert(message, onOk) {
      showModal(
        message || '还没有接入任何其他大模型，无法使用多模型协作。\n\n请打开控制台 → 设置 → API Key 接入，配置至少一个模型后再切换。\n\n点击“确定”回到直连。',
        onOk,
      );
    }

    /** 共享的会话状态：SSE 优先，5 秒轮询兜底。 */
    function useRouterState(sessionId) {
      const [snap, setSnap] = React.useState(null);
      const [error, setError] = React.useState('');

      React.useEffect(() => {
        let alive = true;
        let es = null;

        const load = () => {
          fetchState(sessionId)
            .then((d) => { if (alive) { setSnap(d); setError(''); } })
            .catch((e) => { if (alive) setError(String(e.message || e)); });
        };
        load();

        if (typeof EventSource !== 'undefined') {
          try {
            es = new EventSource(`${EVENTS}?session=${encodeURIComponent(sessionId)}`);
            es.addEventListener('state', (ev) => {
              try {
                const d = JSON.parse(ev.data);
                if (alive && d && (!d.sessionId || d.sessionId === sessionId || sessionId === 'anonymous')) {
                  setSnap(d);
                  setError('');
                }
              } catch { /* ignore malformed frame */ }
            });
            es.onerror = () => {
              // 浏览器会自动重连；轮询同时继续，数字不会冻住
            };
          } catch { es = null; }
        }

        const poll = setInterval(load, 5000);
        return () => {
          alive = false;
          clearInterval(poll);
          if (es) { try { es.close(); } catch { /* ignore */ } }
        };
      }, [sessionId]);

      return [snap, error];
    }

    function GearSwitch(props) {
      const sessionId = sessionIdOf(props);
      const locale = useLocale();
      const T = (k) => tr(locale, k);
      const [snap, error] = useRouterState(sessionId);
      const [pending, setPending] = React.useState('');
      const current = snap?.gear || 'direct';
      const currentMode = snap?.mode || 'manual';
      const transitioning = Boolean(snap && snap.transition && snap.transition !== 'idle');
      const labels = { direct: T('direct'), turbo: T('turbo'), standard: T('standard'), economy: T('economy') };
      const hints = { direct: T('directHint'), turbo: T('turboHint'), standard: T('standardHint'), economy: T('economyHint') };
      const d = snap?.lastDecision;
      const NOTICE = {
        needs_config: '待配置',
        manual_review: '转人工',
        external_required: '需外接',
        config_error: '配置错误',
      };
      const noticeLabel = d ? (NOTICE[d.action] || (d.needsConfig ? '待配置' : '')) : '';

      const revertDirect = () => {
        setGear(sessionId, 'direct')
          .then((d) => { if (d && d.ok !== false) setSnap(d); })
          .catch(() => { /* 下一次轮询会回到真实状态 */ });
      };

      const choose = (gear) => {
        if (!GEARS.includes(gear) || gear === current || pending) return;
        if (transitioning) return;
        if (gear !== 'direct' && snap && snap.hasOtherModels === false) {
          noModelsAlert(undefined, revertDirect);
          return;
        }
        setPending(gear);
        setGear(sessionId, gear)
          .then((d) => {
            if (d && d.ok === false) {
              noModelsAlert(d.error, revertDirect);
              setSnap(d);
              return;
            }
            if (d) setSnap(d);
          })
          .catch(() => { /* 下一次轮询会恢复真实状态 */ })
          .finally(() => setPending(''));
      };

      const chooseMode = (next) => {
        if (next === currentMode || pending) return;
        if (next !== 'manual' && snap && snap.hasOtherModels === false) {
          noModelsAlert(undefined, revertDirect);
          return;
        }
        setPending(next);
        setMode(sessionId, next)
          .then((d) => { if (d && d.ok !== false) setSnap(d); })
          .catch(() => { /* 下一次轮询会恢复真实状态 */ })
          .finally(() => setPending(''));
      };

      const [menuOpen, setMenuOpen] = React.useState(false);
      const [menupos, setMenupos] = React.useState(null);
      const btnRef = React.useRef(null);

      React.useEffect(() => {
        if (!menuOpen) return undefined;
        const close = () => setMenuOpen(false);
        const onKey = (e) => { if (e.key === 'Escape') close(); };
        window.addEventListener('resize', close);
        window.addEventListener('scroll', close, true);
        document.addEventListener('keydown', onKey);
        return () => {
          window.removeEventListener('resize', close);
          window.removeEventListener('scroll', close, true);
          document.removeEventListener('keydown', onKey);
        };
      }, [menuOpen]);

      const openMenu = () => {
        const el = btnRef.current;
        if (!el) return;
        const r = el.getBoundingClientRect();
        const width = 204;
        const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
        const openUp = r.bottom + 8 + 178 > window.innerHeight;
        setMenupos(openUp
          ? { left, width, bottom: window.innerHeight - r.top + 8 }
          : { left, width, top: r.bottom + 8 });
        setMenuOpen(true);
      };

      const modeLabel = currentMode === 'auto' ? '全自动' : currentMode === 'semi' ? '半自动' : labels.direct;
      const MENU_ITEMS = [
        ['manual', '手动（直连）', '关闭流水线，当前模型直接回答'],
        ['semi', '半自动', '方案出来后停一次，等你确认'],
        ['auto', '全自动', '需求到审查一路跑完，不停'],
      ];
      const menuNode = menuOpen && menupos && typeof document !== 'undefined'
        ? h('div', {
          className: 'mmr-menu-mask',
          style: { position: 'fixed', inset: 0, zIndex: 2147483000 },
          onClick: () => setMenuOpen(false),
        },
          h('div', {
            className: 'mmr-menu',
            role: 'menu',
            style: { position: 'fixed', zIndex: 2147483001, width: menupos.width, left: menupos.left, top: menupos.top, bottom: menupos.bottom },
            onClick: (e) => e.stopPropagation(),
          },
            MENU_ITEMS.map(([id, label, hint]) => h('button', {
              key: id,
              type: 'button',
              role: 'menuitemradio',
              'aria-checked': currentMode === id ? 'true' : 'false',
              className: 'mmr-menu-item' + (currentMode === id ? ' on' : ''),
              onClick: () => { setMenuOpen(false); chooseMode(id); },
            },
              h('span', { className: 'mmr-menu-dot', 'aria-hidden': 'true' }),
              h('span', { className: 'mmr-menu-text' }, h('b', null, label), h('small', null, hint))))))
        : null;
      const menu = menuNode && ReactDOM && ReactDOM.createPortal && typeof document !== 'undefined'
        ? ReactDOM.createPortal(menuNode, document.body)
        : menuNode;

      return h('div', { className: 'mmr-gear', 'aria-label': T('gear') },
        h('div', { className: 'mmr-seg' },
          h('button', {
            ref: btnRef,
            type: 'button',
            className: 'mmr-btn' + (currentMode !== 'manual' || current === 'direct' ? ' on' : ''),
            title: '切换模式：手动（直连） / 半自动 / 全自动',
            'aria-haspopup': 'menu',
            'aria-expanded': menuOpen ? 'true' : 'false',
            disabled: Boolean(pending || transitioning),
            onClick: () => {
              // 手动模式下，按钮同时是「直连」档位：不在直连时点它先切回直连。
              if (currentMode === 'manual' && current !== 'direct') { choose('direct'); return; }
              if (menuOpen) setMenuOpen(false); else openMenu();
            },
          }, modeLabel, h('span', { className: 'mmr-caret', 'aria-hidden': 'true' }, '▾')),
          currentMode === 'manual'
            ? [h('span', { key: 'div', className: 'mmr-divider', 'aria-hidden': 'true' }),
              ['turbo', 'standard', 'economy'].map((id) => h('button', {
                key: id,
                type: 'button',
                className: 'mmr-btn' + (current === id ? ' on' : ''),
                title: hints[id],
                'aria-pressed': current === id ? 'true' : 'false',
                disabled: Boolean(pending || transitioning),
                onClick: () => choose(id),
              }, labels[id]))]
            : null),
        noticeLabel
          ? h('button', {
            type: 'button',
            className: 'mmr-warn',
            title: d.reason || noticeLabel,
            onClick: () => openConsole(d.action === 'needs_config' ? '#settings' : ''),
          }, '⚠ ' + noticeLabel)
          : null,
        error
          ? h('span', { className: 'mmr-err', title: error }, T('unavailable'))
          : null,
        menu);
    }

    const MODE_LABEL = { manual: '手动（直连）', semi: '半自动', auto: '全自动' };
    const GEAR_LABEL = { direct: '直连', turbo: '极速', standard: '标准', economy: '经济' };
    const MODEL_SHORT = {
      'deepseek-v4.1-flash': 'DS',
      'kimi-k3.1-pro': 'Kimi',
      'glm-5.3': 'GLM',
      'qwen-3.8-max': 'Qwen',
      'doubao-seed-2.1': '豆包',
      'spark-x2.6': '讯飞',
    };
    const CALL_KIND = { chat: '调用', execute: '执行', fanout: '并行', review: '审查' };
    const SCHED_MODES = [
      { id: 'manual', label: '手动' },
      { id: 'semi', label: '半自动' },
      { id: 'auto', label: '全自动' },
    ];

    /** 调度器：群聊式的调度台，档位/模式/流水线/拍板都在这里。 */
    function SchedulerView(props) {
      const sessionId = sessionIdOf(props);
      const [snap, error] = useRouterState(sessionId);
      const [feed, setFeed] = React.useState([]);
      const prevRef = React.useRef({ mode: null, gear: null, stage: null });
      const mode = snap?.mode || 'manual';
      const gear = snap?.gear || 'direct';
      const pipeline = snap?.pipeline || null;

      // 调度器视图不收文字：进入时隐藏输入区，离开时恢复。
      React.useEffect(() => {
        if (typeof document === 'undefined') return undefined;
        document.body.classList.add('mmr-sched-on');
        return () => document.body.classList.remove('mmr-sched-on');
      }, []);
      const push = React.useCallback((who, text, kind) => {
        const item = {
          id: Date.now() + '-' + Math.random().toString(16).slice(2),
          who: who || 'system',
          text: String(text || ''),
          kind: kind || 'log',
          at: Date.now(),
        };
        setFeed((prev) => (prev.length > 300 ? prev.slice(-300).concat([item]) : prev.concat([item])));
      }, []);

      React.useEffect(() => {
        const prev = prevRef.current;        if (prev.mode !== null && prev.mode !== mode) {
          push('system', '模式：' + (MODE_LABEL[prev.mode] || prev.mode) + ' → ' + (MODE_LABEL[mode] || mode), 'sys');
        }
        prev.mode = mode;
        if (prev.gear !== null && prev.gear !== gear) {
          push('system', '档位：' + (GEAR_LABEL[prev.gear] || prev.gear) + ' → ' + (GEAR_LABEL[gear] || gear), 'sys');
        }
        prev.gear = gear;
        const stage = pipeline && pipeline.status === 'running' ? pipeline.stage : null;
        if (stage && prev.stage !== stage) push('stage', pipeline.label || stage, 'stage');
        prev.stage = stage;
      }, [mode, gear, pipeline && pipeline.stage, pipeline && pipeline.label, push]);

      React.useEffect(() => {
        let es = null;
        try {
          es = new EventSource(EVENTS + '?session=' + encodeURIComponent(sessionId));
          es.addEventListener('pipeline', (ev) => {
            try {
              const d = JSON.parse(ev.data);
              if (d.type === 'stage') push('stage', (d.label || '') + (d.detail ? ' · ' + d.detail : ''), 'stage');
              else if (d.type === 'log') push('system', d.text, 'log');
              else if (d.type === 'checkpoint') {
                const steps = (d.plan && Array.isArray(d.plan.steps)) ? d.plan.steps.length : 0;
                push('plan', '方案已出，等你拍板（' + steps + ' 步）', 'checkpoint');
              } else if (d.type === 'end') {
                push('system', d.ok ? '流水线完成，审查通过' : '流水线结束：' + (d.error || '未通过'), d.ok ? 'ok' : 'bad');
              }
            } catch (e) { /* ignore bad frame */ }
          });
          es.addEventListener('call', (ev) => {
            try {
              const d = JSON.parse(ev.data);
              if (d.sessionId && d.sessionId !== sessionId) return;
              const name = MODEL_SHORT[d.modelId] || d.modelId || 'model';
              const secs = d.ms ? (d.ms / 1000).toFixed(1) + 's' : '';
              const tok = d.completion ? d.completion + ' tok' : '';
              const meta = [secs, tok].filter(Boolean).join(' · ');
              const head = CALL_KIND[d.kind] || '调用';
              push(name, head + (meta ? ' · ' + meta : '') + (d.ok === false ? ' · 失败' : ''), d.ok === false ? 'bad' : 'model');
            } catch (e) { /* ignore bad frame */ }
          });
        } catch (e) { es = null; }
        return () => { if (es) { try { es.close(); } catch (e) { /* ignore */ } } };
      }, [sessionId, push]);

      const answerPipeline = (approve) => {
        fetch(API + '/pipeline/decision', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ sessionId, approve: Boolean(approve) }),
        }).then(() => push('system', approve ? '已同意，继续往下跑' : '已拒绝，流水线停止', approve ? 'ok' : 'bad'))
          .catch((e) => push('system', '提交失败：' + String(e && e.message || e), 'bad'));
      };

      const cancelPipeline = () => {
        fetch(API + '/pipeline/cancel', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ sessionId }),
        }).then(() => push('system', '已请求取消流水线', 'bad'))
          .catch((e) => push('system', '取消失败：' + String(e && e.message || e), 'bad'));
      };

      return h('div', { className: 'mmr-sched' },
        h('div', { className: 'mmr-sched-top' },
          h('div', { className: 'mmr-sched-ro' },
            h('span', { className: 'mmr-sched-ro-label' }, '模式'),
            h('span', { className: 'mmr-sched-ro-value' }, MODE_LABEL[mode]),
            h('span', { className: 'mmr-sched-sep' }, '·'),
            h('span', { className: 'mmr-sched-ro-label' }, '档位'),
            h('span', { className: 'mmr-sched-ro-value' }, GEAR_LABEL[gear])),
          h('span', { className: 'mmr-sched-hint' }, '在顶部切换')),
        h('div', { className: 'mmr-sched-status' },
          pipeline
            ? h('span', null, '流水线 ' + (pipeline.label || pipeline.stage) + '（' + pipeline.status + '）')
            : h('span', null, '空闲 · 没有在跑的流水线'),
          pipeline && pipeline.status === 'running'
            ? h('button', { type: 'button', className: 'mmr-sched-link', onClick: cancelPipeline }, '取消流水线')
            : null,
          error ? h('span', { className: 'mmr-sched-err' }, error) : null),
        h('details', { className: 'mmr-sched-prompt' },
          h('summary', null, '当前注入的前缀'),
          h('pre', { className: 'mmr-sched-prompt-body' },
            mode === 'manual'
              ? '手动模式：不注入任何前缀。'
              : '当前模式：' + (mode === 'semi' ? '半自动' : '全自动')
                + '。开工前先调用 mmr_contract 拿契约，按它逐段执行。\n\n'
                + ((snap && snap.workflow) || []).map((s) => '· ' + s).join('\n'))),
        pipeline && pipeline.checkpoint
          ? h('div', { className: 'mmr-sched-card' },
            h('div', { className: 'mmr-sched-card-title' }, '等你拍板'),
            h('div', { className: 'mmr-sched-card-body' },
              pipeline.checkpoint.prompt || '方案已生成，确认后开始实现。'),
            pipeline.checkpoint.detail
              ? h('div', { className: 'mmr-sched-card-note' }, pipeline.checkpoint.detail)
              : null,
            h('div', { className: 'mmr-sched-card-actions' },
              h('button', { type: 'button', className: 'mmr-btn on', onClick: () => answerPipeline(true) }, '同意，继续'),
              h('button', { type: 'button', className: 'mmr-btn', onClick: () => answerPipeline(false) }, '不同意，停')))
          : null,
        h('div', { className: 'mmr-sched-feed', role: 'log' },
          feed.length
            ? feed.map((e) => h('div', { key: e.id, className: 'mmr-sched-row ' + e.kind },
              h('span', { className: 'mmr-sched-who' }, e.who),
              h('span', { className: 'mmr-sched-text' }, e.text),
              h('span', { className: 'mmr-sched-time' }, new Date(e.at).toLocaleTimeString('zh-CN', { hour12: false }))))
            : h('div', { className: 'mmr-sched-empty' }, '还没有调度记录。切换模式或档位、跑流水线，这里会像群聊一样滚起来。')));
    }

    function formatSpeed(n) {
      const v = Number(n) || 0;
      if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
      if (v >= 100) return String(Math.round(v));
      return String(Math.round(v * 10) / 10);
    }

    /** 打开 daemon 直连的控制台地址，绕开 DSH 自身的页面鉴权/弹窗拦截。 */
    async function openConsole(hash) {
      try {
        const r = await fetch(`${API}/console-url`, { headers: { accept: 'application/json' } });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || !d.url) throw new Error(d.error || `HTTP ${r.status}`);
        const url = String(d.url) + (hash || '');
        const win = window.open(url, '_blank', 'noopener,noreferrer');
        if (!win) window.location.href = url; // 弹窗被拦截时退化为当前页打开
      } catch (e) {
        try { window.alert('控制台打不开：' + String(e?.message || e)); } catch { /* ignore */ }
      }
    }

    function sessionIdOf(props) {
      return String(props?.sessionId || props?.session?.id || props?.session?.sessionId || 'anonymous');
    }

    const SELECTED_MODEL_LABELS = {
      'deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
      'deepseek-flash': 'DeepSeek V4.1 Flash',
      'kimi-k3.1-pro': 'Kimi K3.1 Pro',
      'KimiV3.1 Pro': 'Kimi K3.1 Pro',
      'glm-5.3': 'GLM-5.3',
      'qwen3.8-max': 'Qwen3.8-Max',
      'doubao-seed-2-1-pro-260915': '豆包 Seed2.1',
      'MiniMax-M3': 'MiniMax M3',
    };

    function selectedModelLabel(selection) {
      const model = String(selection?.model || '');
      const provider = String(selection?.provider || '');
      return SELECTED_MODEL_LABELS[model]
        || SELECTED_MODEL_LABELS[`${provider}/${model}`]
        || model
        || provider
        || '';
    }

    /** 会话标题右侧的紧凑状态：模型名 + 速度常驻显示，空闲时显示 0 tok/s。 */
    function RouterStatus(props) {
      const sessionId = sessionIdOf(props);
      const locale = useLocale();
      const T = (k) => tr(locale, k);
      const [snap] = useRouterState(sessionId);
      const modelSelection = props.useProjection('modelSelection');
      const selected = modelSelection?.next || modelSelection?.lastUsed;
      const selectedLabel = selectedModelLabel(selected);
      const busy = Boolean(snap?.busy);
      const dsBusy = Boolean(snap?.dsBusy);
      const pipelineRunning = Boolean(snap?.pipeline && snap.pipeline.status === 'running');
      const main = pipelineRunning
        ? `流水线 · ${snap.pipeline.label || snap.pipeline.stage || '运行中'}`
        : (selectedLabel || (dsBusy ? 'DS 执行中' : (snap?.mainModelLabel || snap?.mainModel || 'DeepSeek V4.1 Flash')));
      const workers = Math.max(0, Number(snap?.workers) || 0);
      const activeCount = Object.keys(snap?.activeModels || {}).length + (dsBusy ? 1 : 0);
      const countLabel = activeCount === 0 ? '空闲' : activeCount === 1 ? '单个' : `${activeCount} 个并行`;
      const totalSpeed = formatSpeed(snap?.totalTokPerSec ?? snap?.tokPerSec ?? 0);
      const speed = formatSpeed(snap?.tokPerSec || 0);
      const mediaBusy = activeCount > 0 && totalSpeed === '0' && !dsBusy;
      const transition = snap?.transition && snap.transition !== 'idle' ? snap.transition : '';
      if (transition) {
        const label = transition === 'warming' ? '预热中' : '停止中';
        return h('span', { className: 'mmr-status transitioning', title: label },
          h('span', { className: 'mmr-dot', 'aria-hidden': 'true' }),
          h('span', { className: 'mmr-status-main' }, main),
          h('span', { className: 'mmr-sep' }, '·'),
          h('span', { className: 'mmr-status-speed' }, `${label}…`));
      }
      return h('span', { className: 'mmr-status' + (busy ? '' : ' idle'), title: busy ? `${T('running')} · ${T('total')}` : '空闲 · 总速度' },
        h('span', { className: 'mmr-dot', 'aria-hidden': 'true' }),
        h('span', { className: 'mmr-status-main' }, main),
        h('span', { className: 'mmr-sep' }, '·'),
        h('span', { className: 'mmr-status-count' }, countLabel),
        h('span', { className: 'mmr-sep' }, '·'),
        h('span', { className: 'mmr-status-speed' }, dsBusy && totalSpeed === '0' ? (activeCount > 1 ? '并行中' : '执行中') : (mediaBusy ? '处理中' : `${totalSpeed} tok/s`)),
        h('span', { className: 'mmr-status-total' }, T('total')));
    }

    /** 失败/待配置横幅：只在最近一次决策异常时出现。 */
    function RouterAlert(props) {
      const sessionId = sessionIdOf(props);
      const [snap] = useRouterState(sessionId);
      const [dismissed, setDismissed] = React.useState('');
      const d = snap?.lastDecision;
      const out = snap?.lastOutcome;
      const NOTICE = {
        needs_config: '待配置模型',
        manual_review: '需要人工确认',
        external_required: '需要外接生成位',
        config_error: '调度配置错误',
      };
      const OUTCOME = {
        retry: '执行失败 · 自动重试',
        escalate: '连续失败 · 升级 Kimi',
        fallback_direct: '连续 3 次失败 · 已切回直连',
      };
      const outcomeLabel = out && OUTCOME[out.action] ? OUTCOME[out.action] : '';
      if (outcomeLabel && dismissed !== `outcome:${out.taskId}:${out.action}`) {
        return h('div', { className: 'mmr-alert', role: 'status' },
          h('span', { className: 'mmr-alert-ico', 'aria-hidden': 'true' }, '⚠'),
          h('span', { className: 'mmr-alert-text', title: out.reason || outcomeLabel }, `${outcomeLabel}：${out.reason || ''}`),
          h('button', {
            type: 'button', className: 'mmr-alert-close', 'aria-label': '关闭',
            onClick: () => setDismissed(`outcome:${out.taskId}:${out.action}`),
          }, '×'));
      }
      const label = d ? (NOTICE[d.action] || (d.needsConfig ? '待配置模型' : '')) : '';
      if (!d || !label || dismissed === d.id) return null;
      return h('div', { className: 'mmr-alert', role: 'status' },
        h('span', { className: 'mmr-alert-ico', 'aria-hidden': 'true' }, '⚠'),
        h('span', { className: 'mmr-alert-text', title: d.reason || label }, `${label}：${d.reason || ''}`),
        h('button', {
          type: 'button', className: 'mmr-alert-go',
          onClick: () => openConsole(d.action === 'needs_config' ? '#settings' : ''),
        }, '去控制台'),
        h('button', {
          type: 'button', className: 'mmr-alert-close', 'aria-label': '关闭',
          onClick: () => setDismissed(d.id),
        }, '×'));
    }

    /** 主会话区状态：预热/停止期间锁发送；并行时显示其他模型的运行状态，不显示过程。 */
    const DOCK_MODEL_LABELS = {
      'deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
      'kimi-k3.1-pro': 'Kimi K3.1 Pro',
      'glm-5.3': 'GLM-5.3',
      'qwen-3.8-max': 'Qwen3.8-Max',
      'doubao-seed-2.1': '豆包 Seed2.1',
      'spark-x2.6': '讯飞星火 X2.6',
      'minimax-h3': '外接生成位',
    };
    const WARMUP_LABELS = { warming: '预热中', ready: '就绪', error: '预热失败', off: '未配置' };

    function DockStatus(props) {
      const sessionId = sessionIdOf(props);
      const [snap] = useRouterState(sessionId);
      const [readyNotice, setReadyNotice] = React.useState('');
      const prevTransition = React.useRef('');
      const transition = snap?.transition && snap.transition !== 'idle' ? snap.transition : '';
      const guarded = transition === 'warming' || transition === 'stopping';
      const warmup = snap?.warmup || {};
      const active = snap?.activeModels || {};
      const entries = [];

      React.useEffect(() => {
        if (prevTransition.current === 'warming' && transition === '') {
          setReadyNotice(`${snap?.gearLabel || '多模型'} 已就绪`);
          const timer = setTimeout(() => setReadyNotice(''), 3500);
          prevTransition.current = transition;
          return () => clearTimeout(timer);
        }
        prevTransition.current = transition;
        return undefined;
      }, [transition, snap?.gearLabel]);

      React.useEffect(() => {
        if (!readyNotice) return undefined;
        const timer = setTimeout(() => setReadyNotice(''), 3500);
        return () => clearTimeout(timer);
      }, [readyNotice]);

      if (transition === 'warming') {
        for (const [id, state] of Object.entries(warmup)) {
          if (state === 'off') continue;
          entries.push({
            id,
            label: DOCK_MODEL_LABELS[id] || id,
            state,
            status: WARMUP_LABELS[state] || state,
          });
        }
      } else {
        for (const [id] of Object.entries(active)) {
          entries.push({ id, label: DOCK_MODEL_LABELS[id] || id, state: 'active', status: '运行中' });
        }
      }
      if (snap?.dsBusy && !entries.some((e) => e.id === 'deepseek-v4.1-flash')) {
        entries.push({ id: 'deepseek-v4.1-flash', label: DOCK_MODEL_LABELS['deepseek-v4.1-flash'], state: 'active', status: '执行中' });
      }
      const pipelineRunning = Boolean(snap?.pipeline && snap.pipeline.status === 'running');
      if (pipelineRunning) {
        entries.push({ id: 'pipeline', label: `流水线 · ${snap.pipeline.label || snap.pipeline.stage || ''}`, state: 'active', status: '运行中' });
      }

      const [recentEntries, setRecentEntries] = React.useState([]);
      const entryKey = entries.map((e) => `${e.id}:${e.state}:${e.status}`).join('|');
      React.useEffect(() => {
        if (snap?.gear === 'direct') {
          if (recentEntries.length) setRecentEntries([]);
          return undefined;
        }
        if (guarded) return undefined;
        if (entries.length) {
          setRecentEntries(entries.map((e) => ({ ...e })));
          return undefined;
        }
        if (!recentEntries.length) return undefined;
        const timer = setTimeout(() => setRecentEntries([]), 5000);
        return () => clearTimeout(timer);
      }, [entryKey, guarded, snap?.gear]);

      React.useEffect(() => {
        const apply = () => {
          const nodes = document.querySelectorAll('button[aria-label*="发送"],button[title*="发送"],button[data-testid*="send"],button[type="submit"]');
          nodes.forEach((el) => {
            if (guarded) {
              if (!el.dataset.mmrWasDisabled) el.dataset.mmrWasDisabled = el.disabled ? '1' : '0';
              if (!el.disabled) el.disabled = true;
              el.style.opacity = '0.35';
              el.style.cursor = 'not-allowed';
            } else if (el.dataset.mmrWasDisabled) {
              el.disabled = el.dataset.mmrWasDisabled === '1';
              delete el.dataset.mmrWasDisabled;
              el.style.opacity = '';
              el.style.cursor = '';
            }
          });
        };
        document.body.classList.toggle('mmr-transitioning', guarded);
        apply();
        const obs = new MutationObserver(apply);
        obs.observe(document.body, { childList: true, subtree: true });
        const onKey = (e) => {
          if (!guarded) return;
          if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            e.stopPropagation();
          }
        };
        const onClick = (e) => {
          if (!guarded) return;
          const btn = e.target && e.target.closest ? e.target.closest('button') : null;
          if (!btn) return;
          const mark = `${btn.getAttribute('aria-label') || ''}${btn.getAttribute('title') || ''}${btn.dataset.testid || ''}`;
          if (btn.type === 'submit' || /发送|send/i.test(mark)) {
            e.preventDefault();
            e.stopPropagation();
          }
        };
        document.addEventListener('keydown', onKey, true);
        document.addEventListener('click', onClick, true);
        return () => {
          obs.disconnect();
          document.removeEventListener('keydown', onKey, true);
          document.removeEventListener('click', onClick, true);
          document.body.classList.remove('mmr-transitioning');
          document.querySelectorAll('[data-mmr-was-disabled]').forEach((el) => {
            el.disabled = el.dataset.mmrWasDisabled === '1';
            delete el.dataset.mmrWasDisabled;
            el.style.opacity = '';
            el.style.cursor = '';
          });
        };
      }, [guarded]);

      const displayEntries = entries.length ? entries : recentEntries;
      const finished = !guarded && entries.length === 0 && recentEntries.length > 0;
      if (!guarded && displayEntries.length === 0 && !readyNotice) return null;
      const total = displayEntries.length;
      const readyCount = displayEntries.filter((e) => e.state === 'ready').length;
      const title = readyNotice || (finished ? '本轮已调用' : (pipelineRunning
        ? `算子流水线 · ${snap.pipeline.label || snap.pipeline.stage || '运行中'}`
        : transition === 'warming'
        ? (total ? `正在预热 ${total} 个模型` : '正在准备模型')
        : transition === 'stopping'
          ? '正在停止其他模型'
          : '多模型运行中'));
      const subtitle = finished
        ? `${total} 个模型 · 已完成`
        : readyNotice
          ? `并发上限 ${snap?.maxWorkers || '-'} · 缓存 ${snap?.cacheMode === 'forced' ? '强制复用' : snap?.cacheMode === 'off' ? '关闭' : '复用'}`
          : transition === 'warming'
            ? (total ? `${readyCount}/${total} 就绪 · 就绪前暂不能发送` : '就绪前暂不能发送')
            : transition === 'stopping'
              ? '停止完成前暂不能发送'
              : `${total} 个模型并行执行 · 仅显示状态`;
      const progress = total ? Math.round((readyCount / total) * 100) : 0;

      return h('div', { className: 'mmr-dock-status', role: 'status', 'aria-live': 'polite' },
        h('div', { className: 'mmr-status-card' },
          h('div', { className: 'mmr-status-head' },
            h('span', { className: 'mmr-spinner' + (guarded ? ' on' : ' ready'), 'aria-hidden': 'true' }),
            h('div', { className: 'mmr-status-heading' },
              h('div', { className: 'mmr-status-title' }, title),
              h('div', { className: 'mmr-status-sub' }, subtitle)),
            guarded ? h('span', { className: 'mmr-lock' }, '发送已暂停') : null,
            h('button', {
              type: 'button',
              className: 'mmr-alert-close',
              'aria-label': '关闭',
              title: '关闭这条状态',
              onClick: () => {
                setReadyNotice('');
                setRecentEntries([]);
                if (pipelineRunning) {
                  fetch(`${API}/pipeline/clear`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ sessionId }),
                  }).catch(() => { /* 下一次轮询会同步真实状态 */ });
                }
              },
            }, '×')),
          displayEntries.length
            ? h('div', { className: 'mmr-model-grid' },
              displayEntries.map((e) => h('div', { key: e.id, className: 'mmr-model-chip ' + (finished ? 'ready' : e.state) },
                h('span', { className: 'mmr-chip-dot', 'aria-hidden': 'true' }),
                h('span', { className: 'mmr-chip-name' }, e.label),
                h('span', { className: 'mmr-chip-state' }, finished ? '已完成' : e.status))))
            : null,
          transition === 'warming' && total
            ? h('div', { className: 'mmr-progress', 'aria-hidden': 'true' },
              h('i', { style: { width: `${progress}%` } }))
            : null));
    }

    /** 屏幕正中的“未接入大模型”提示；确定后回到直连。 */
    function RouterModal() {
      const [m, setM] = React.useState(modalState);
      React.useEffect(() => {
        const fn = () => setM(modalState);
        modalListeners.add(fn);
        return () => { modalListeners.delete(fn); };
      }, []);
      if (!m.open) return null;
      return h('div', { className: 'mmr-modal-mask' },
        h('div', {
          className: 'mmr-modal',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'mmr-modal-title',
        },
          h('div', { className: 'mmr-modal-title', id: 'mmr-modal-title' }, '未接入大模型'),
          h('div', { className: 'mmr-modal-body' }, m.message),
          h('div', { className: 'mmr-modal-actions' },
            h('button', {
              type: 'button',
              className: 'mmr-modal-ok',
              autoFocus: true,
              onClick: () => {
                const cb = m.onOk;
                closeModal();
                if (cb) cb();
              },
            }, '确定'))));
    }

    /** 四档开关旁边的本地控制台入口。 */
    function ConsoleLink() {
      const locale = useLocale();
      const T = (k) => tr(locale, k);
      const [pending, setPending] = React.useState(false);
      const click = async (e) => {
        e.preventDefault();
        if (pending) return;
        setPending(true);
        await openConsole();
        setPending(false);
      };
      return h('button', {
        type: 'button',
        className: 'mmr-console-link',
        title: T('console'),
        onClick: click,
      },
        h('span', { className: 'mmr-console-ico', 'aria-hidden': 'true' }, '↗'),
        h('span', null, T('console')));
    }

    const client = {
      inject: ['slots', 'locale'],
      apply(ctx) {
        try { localeRef = ctx.locale; } catch { localeRef = null; }
        if (!disposeStyles) disposeStyles = ensureStyles();
        ctx.effect(() => () => {
          if (disposeStyles) { disposeStyles(); disposeStyles = null; }
          localeRef = null;
        }, 'multi-model-router: client styles');

        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: 'szs-scheduler',
          order: 15,
          label: '调度器',
        }, SchedulerView));

        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'multi-model-router-gear',
          order: 10,
          label: 'Multi-model gear',
        }, GearSwitch));

        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'multi-model-router-status',
          order: 11,
          label: 'Multi-model running status',
        }, RouterStatus));

        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'multi-model-router-console',
          order: 12,
          label: 'Multi-model console',
        }, ConsoleLink));

        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'multi-model-router-dock',
          order: 4,
          label: 'Multi-model warmup and worker status',
        }, DockStatus));

        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'multi-model-router-alert',
          order: 5,
          label: 'Multi-model alert banner',
        }, RouterAlert));

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'multi-model-router-modal',
          order: 100,
        }, RouterModal));
      },
    };
    return client;
  },
});
