// FlowLedger PWA & Hybrid App Registration & Installation Handler
(function () {
  'use strict';

  let deferredInstallPrompt = null;

  // 1. Register Service Worker & surface update notifications
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('/sw.js')
        .then(reg => {
          console.log('FlowLedger ServiceWorker active with scope:', reg.scope);
          reg.addEventListener('updatefound', () => {
            const nextWorker = reg.installing;
            if (!nextWorker) return;
            nextWorker.addEventListener('statechange', () => {
              if (nextWorker.state === 'installed' && navigator.serviceWorker.controller) {
                if (window.UI && typeof window.UI.toast === 'function') {
                  window.UI.toast('New FlowLedger version available — refresh to update.', 'info', 6000);
                }
              }
            });
          });
        })
        .catch(err => {
          console.warn('FlowLedger ServiceWorker registration failed:', err);
        });
    });
  }

  // 2. Mobile / Desktop Install Prompt (beforeinstallprompt)
  window.addEventListener('beforeinstallprompt', e => {
    // Prevent the default browser mini-infobar from appearing on mobile
    e.preventDefault();
    deferredInstallPrompt = e;

    // Show custom Install button in sidebar and mobile header
    const installBtns = document.querySelectorAll('.pwa-install-action');
    installBtns.forEach(btn => {
      btn.style.display = 'flex';
      btn.onclick = async () => {
        if (!deferredInstallPrompt) return;
        deferredInstallPrompt.prompt();
        const choice = await deferredInstallPrompt.userChoice;
        if (choice.outcome === 'accepted') {
          console.log('User installed FlowLedger');
        }
        deferredInstallPrompt = null;
        installBtns.forEach(b => (b.style.display = 'none'));
      };
    });
  });

  // 3. Track successful installation
  window.addEventListener('appinstalled', () => {
    console.log('FlowLedger successfully installed as app');
    deferredInstallPrompt = null;
    document.querySelectorAll('.pwa-install-action').forEach(b => (b.style.display = 'none'));
    if (window.UI && typeof window.UI.toast === 'function') {
      window.UI.toast('FlowLedger installed on your device!', 'success');
    }
  });

  // 4. Online / Offline status monitoring with persistent banner
  function setOfflineBanner(isOffline) {
    const id = 'flOfflineBanner';
    let banner = document.getElementById(id);
    if (isOffline) {
      if (!banner) {
        banner = document.createElement('div');
        banner.id = id;
        banner.setAttribute('role', 'status');
        banner.style.cssText = 'position:fixed;bottom:16px;left:50%;transform:translateX(-50%);z-index:9999;background:#92400e;color:#fef3c7;padding:8px 14px;border-radius:8px;font-size:12.5px;font-weight:500;box-shadow:0 4px 12px rgba(0,0,0,0.25);max-width:90vw;text-align:center;';
        banner.textContent = 'Offline — app shell is cached, but viewing live data or saving changes requires a connection.';
        document.body.appendChild(banner);
      }
    } else if (banner) {
      banner.remove();
    }
  }

  if (!navigator.onLine) {
    window.addEventListener('DOMContentLoaded', () => setOfflineBanner(true));
  }

  window.addEventListener('offline', () => {
    setOfflineBanner(true);
    if (window.UI && typeof window.UI.toast === 'function') {
      window.UI.toast("You're offline — app shell is available, but changes cannot be saved until you reconnect.", 'warning', 5000);
    }
  });

  window.addEventListener('online', async () => {
    setOfflineBanner(false);
    if (window.UI && typeof window.UI.toast === 'function') {
      window.UI.toast('Connection restored', 'success');
    }
    if (window.App && typeof window.App.loadDashboard === 'function' && localStorage.getItem('fl_user')) {
      try {
        await window.App.loadDashboard();
      } catch (_) {}
    }
  });

  // 5. Native Capacitor / Hybrid Detection
  window.FlowLedgerHybrid = {
    isNative: !!window.Capacitor,
    platform: window.Capacitor ? window.Capacitor.getPlatform() : 'web',
    promptInstall: () => {
      if (deferredInstallPrompt) deferredInstallPrompt.prompt();
    }
  };
})();
