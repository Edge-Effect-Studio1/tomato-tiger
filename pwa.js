// Installable-app layer, switched ON. Loaded by the survey page (index.html), which stays unchanged
// whether this layer is on or off. It adds the manifest and icon tags (so nothing 404s while the layer is
// off) and registers the service worker in /sw.js. To turn it OFF: replace this file with the no-op
// version and deploy sw.js with VERSION = 'off' (see the comment in sw.js).
(function () {
  try {
    var add = function (tag, attrs) {
      var el = document.createElement(tag);
      for (var k in attrs) el.setAttribute(k, attrs[k]);
      document.head.appendChild(el);
    };
    add('link', { rel: 'manifest', href: '/manifest.webmanifest' });
    add('link', { rel: 'icon', type: 'image/png', href: '/icons/favicon-64.png' });
    add('link', { rel: 'apple-touch-icon', href: '/icons/icon-192.png' });
    add('meta', { name: 'theme-color', content: '#193B0A' });
    add('meta', { name: 'mobile-web-app-capable', content: 'yes' });
    add('meta', { name: 'apple-mobile-web-app-capable', content: 'yes' });
    add('meta', { name: 'apple-mobile-web-app-title', content: 'Adams Survey' });
    var secure = location.protocol === 'https:' || location.hostname === 'localhost';
    if ('serviceWorker' in navigator && secure) {
      window.addEventListener('load', function () {
        navigator.serviceWorker.register('/sw.js').catch(function () { /* the page works fine without it */ });
      });
    }
  } catch (e) { /* never let the app layer break the survey */ }
})();
