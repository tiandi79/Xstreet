// Paste into x.com DevTools Console after opening Following timeline.
// Hooks fetch + XHR; keeps Home/Following timeline GraphQL JSON; exposes dump.
(function () {
  if (window.__xGqlHookInstalled) { console.log('hook already on'); return; }
  window.__xGqlHookInstalled = true;
  window.__xGqlCaptures = [];
  const interesting = /Home(Latest|Timeline)|Following|SearchTimeline|UserTweets|TweetDetail/i;
  function note(url, body) {
    try {
      if (!body || typeof body !== 'object') return;
      const u = String(url || '');
      if (!/graphql|api\.x\.com|twitter\.com/i.test(u) && !interesting.test(u)) {
        // still keep if looks like timeline payload
        if (!body.data) return;
      }
      window.__xGqlCaptures.push({ t: Date.now(), url: u.slice(0, 500), body });
      console.log('[x-gql] captured', window.__xGqlCaptures.length, u.slice(0, 120));
    } catch (e) {}
  }
  const ofetch = window.fetch;
  window.fetch = async function () {
    const res = await ofetch.apply(this, arguments);
    try {
      const url = (arguments[0] && arguments[0].url) || arguments[0];
      const clone = res.clone();
      const ct = clone.headers.get('content-type') || '';
      if (/json/i.test(ct) || /graphql/i.test(String(url))) {
        clone.json().then((j) => note(url, j)).catch(() => {});
      }
    } catch (e) {}
    return res;
  };
  const XO = XMLHttpRequest.prototype.open;
  const XS = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) { this.__u = u; return XO.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function () {
    this.addEventListener('load', function () {
      try {
        const ct = this.getResponseHeader('content-type') || '';
        if (/json/i.test(ct)) note(this.__u, JSON.parse(this.responseText));
      } catch (e) {}
    });
    return XS.apply(this, arguments);
  };
  window.__xGqlDump = function () {
    const blob = new Blob([JSON.stringify(window.__xGqlCaptures)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'x-gql-captures.json';
    a.click();
    return window.__xGqlCaptures.length;
  };
  console.log('x-gql hook ready; scroll Following, then __xGqlDump()');
})();
