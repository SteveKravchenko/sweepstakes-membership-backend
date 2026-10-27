import { STAGING_BANNER } from './html.js';

/**
 * Sandbox checkout kit (M1.9, M2.7): a bare test page for running real sandbox checkouts, the
 * account actions (card update, renewal off/on, plan change, pay now), the waitlist, and the
 * staging test tools (inspect a member, entries preview, make a renewal due today, run the
 * billing or reconciliation now).
 * Served ONLY with ANET_ENV=sandbox: locally with APP_ENV=development, and on staging behind the
 * staging login (STAGING_ACCESS_PASSWORD), with password emails in the test mailbox (routes/dev.ts).
 * Card data goes from this page straight to Authorize.Net (Accept.js); our API only ever
 * receives the nonce. Test data is synthetic; use Authorize.Net sandbox test cards only.
 */
export function checkoutKitHtml(mode: 'development' | 'staging' = 'development'): string {
  const staging = mode === 'staging';
  const mailHelp = staging
    ? 'After a purchase, the &ldquo;set your password&rdquo; email appears in the <a href="/dev/mailbox">test mailbox</a> (not sent on staging).'
    : 'After a purchase, a &ldquo;set your password&rdquo; email is written to <code>.data/dev-mail/</code> (newest file).';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>Sandbox Checkout Kit</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 760px; margin: 24px auto; padding: 0 16px; }
  fieldset { margin: 0 0 16px; border: 1px solid #8884; border-radius: 8px; }
  label { display: grid; grid-template-columns: 170px 1fr; gap: 8px; margin: 6px 0; align-items: center; }
  input, select { padding: 6px; font: inherit; }
  button { padding: 10px 18px; font: inherit; font-weight: 600; }
  pre { background: #8881; padding: 12px; border-radius: 8px; white-space: pre-wrap; word-break: break-word; }
  .warn { background: #fc03; padding: 8px 12px; border-radius: 8px; }
  .staging { background: #f60; color: #fff; padding: 10px 14px; border-radius: 8px; font-weight: 600; }
  @media (max-width: 560px) { label { grid-template-columns: 1fr; } }
</style>
</head>
<body>
${staging ? `<p class="staging">${STAGING_BANNER}</p>` : ''}
<h1>Sandbox Checkout Kit</h1>
<p class="warn">Authorize.Net <b>sandbox</b> only. Use sandbox test cards (e.g. Visa 4111111111111111).
Billing ZIP <b>46282</b> = decline. Never enter real card or personal data.</p>

<form id="form">
<fieldset><legend>Plan</legend>
  <label>Tier <select id="tier"><option>explorer</option><option selected>patron</option><option>ambassador</option></select></label>
  <label>Period <select id="period"><option selected>monthly</option><option>annual</option></select></label>
</fieldset>
<fieldset><legend>Member (synthetic)</legend>
  <label>Email <input id="email" type="email" required></label>
  <label>First name <input id="firstName" value="Sandbox" required></label>
  <label>Last name <input id="lastName" value="Tester" required></label>
  <label>Date of birth <input id="dob" type="date" value="1985-06-15" required></label>
  <label>Phone <input id="phone" value="(512) 555-0142" required></label>
  <label>Street <input id="addressLine1" value="1 Test St" required></label>
  <label>City <input id="city" value="Austin" required></label>
  <label>State <input id="state" value="TX" maxlength="2" required></label>
  <label>ZIP <input id="zip" value="78701" required></label>
</fieldset>
<fieldset><legend>Card (goes to Authorize.Net only)</legend>
  <label>Name on card <input id="cardName" value="Kay Cardholder" maxlength="64" autocomplete="off"></label>
  <label>Card number <input id="cardNumber" value="4111111111111111" autocomplete="off"></label>
  <label>Exp. month (MM) <input id="expMonth" value="12" maxlength="2"></label>
  <label>Exp. year (YYYY) <input id="expYear" value="2030" maxlength="4"></label>
  <label>CVV <input id="cardCode" value="123" maxlength="4" autocomplete="off"></label>
</fieldset>
<fieldset><legend>Checkboxes (text version v1)</legend>
  <label><input type="checkbox" id="c1"> Terms, Official Rules, Refund Policy</label>
  <label><input type="checkbox" id="c2"> 21 or older, not NY or FL</label>
  <label><input type="checkbox" id="c3"> Recurring billing authorization</label>
</fieldset>
<button type="submit">BECOME A MEMBER</button>
</form>
<p>Idempotency-Key: <code id="key"></code></p>
<h2>Result</h2>
<pre id="out">Loading config…</pre>

<h2 id="password">Member login (email and password)</h2>
<p>${mailHelp}
Open the link in it: it brings you back here with the token filled in. &ldquo;Forgot password&rdquo; works the same way.</p>
<fieldset><legend>1. Set or reset the password (from the emailed link)</legend>
  <label>Token from the link <input id="resetToken" autocomplete="off"></label>
  <label>New password (10+ characters) <input id="newPassword" type="password" autocomplete="new-password"></label>
  <p><button type="button" id="savePassword">Save password (logs you in)</button></p>
</fieldset>
<fieldset><legend>2. Log in</legend>
  <label>Email <input id="loginEmail" type="email"></label>
  <label>Password <input id="loginPassword" type="password" autocomplete="current-password"></label>
  <p>
    <button type="button" id="login">Log in</button>
    <button type="button" id="me">GET /v1/me</button>
    <button type="button" id="logout">Log out</button>
    <button type="button" id="forgot">Forgot password</button>
  </p>
</fieldset>
<fieldset><legend>3. Change password (while logged in)</legend>
  <label>Current password <input id="currentPassword" type="password" autocomplete="current-password"></label>
  <label>New password <input id="changedPassword" type="password" autocomplete="new-password"></label>
  <p><button type="button" id="changePassword">Change password</button></p>
</fieldset>
<pre id="loginOut">Use the email of a member you created above.</pre>

<h2 id="account">Account actions (while logged in, M2.4)</h2>
<fieldset><legend>Subscription</legend>
  <p>
    <button type="button" id="subscription">GET /v1/me/subscription</button>
    <button type="button" id="cancelRenewal">Turn renewal off</button>
    <button type="button" id="resumeRenewal">Turn renewal on</button>
    <button type="button" id="payNow">Pay now (past due)</button>
  </p>
  <label>New tier <select id="newTier"><option>explorer</option><option>patron</option><option selected>ambassador</option></select></label>
  <label>New period <select id="newPeriod"><option selected>monthly</option><option>annual</option></select></label>
  <p>
    <button type="button" id="previewChange">Preview plan change</button>
    <button type="button" id="change">Change plan</button>
    <button type="button" id="undoChange">Undo plan change</button>
  </p>
</fieldset>
<fieldset><legend>Update card (goes to Authorize.Net only)</legend>
  <label>Name on card <input id="newCardName" value="Kay Cardholder" maxlength="64" autocomplete="off"></label>
  <label>Card number <input id="newCardNumber" value="5424000000000015" autocomplete="off"></label>
  <label>Exp. month (MM) <input id="newExpMonth" value="11" maxlength="2"></label>
  <label>Exp. year (YYYY) <input id="newExpYear" value="2031" maxlength="4"></label>
  <label>CVV <input id="newCardCode" value="900" maxlength="4" autocomplete="off"></label>
  <p><button type="button" id="updateCard">Update card</button></p>
</fieldset>
<pre id="accountOut">Log in first (section 2).</pre>

<h2>Waitlist (M2.6)</h2>
<fieldset><legend>Join the waitlist</legend>
  <label>Email <input id="waitlistEmail" type="email"></label>
  <label><input type="checkbox" id="waitlistBot"> Fill the hidden bot field (should store nothing)</label>
  <p><button type="button" id="joinWaitlist">Join</button></p>
</fieldset>
<pre id="waitlistOut">The answer is always 202, whatever happened (it never says if the email was already there).</pre>

<h2>Test tools (sandbox only, M2.7)</h2>
<p class="warn"><b>Run billing now</b> charges the sandbox renewals that are due, and only exists when
<code>BILLING_RUN_ENABLED=true</code>. <b>Make renewal due today</b> moves that member's billing date to today.
<b>Due in 5 days</b> (monthly) or <b>Due in 30 days</b> (annual) moves it ahead so the renewal reminder email is due now (sent by the email job within 5 minutes; only while renewal charges are on).</p>
<fieldset><legend>One member</legend>
  <label>Member email <input id="toolEmail" type="email"></label>
  <label>Entries as of <input id="asOf" type="date" value="2027-07-08"></label>
  <p>
    <button type="button" id="inspect">Inspect</button>
    <button type="button" id="preview">Entries preview</button>
    <button type="button" id="makeDue">Make renewal due today</button>
    <button type="button" id="makeDue5">Due in 5 days (monthly reminder)</button>
    <button type="button" id="makeDue30">Due in 30 days (annual reminder)</button>
  </p>
</fieldset>
<fieldset><legend>Demo member for the member pages (M3)</legend>
  <p>Creates a fictional member paid from Apr 1, 2027 up to the "Entries as of" date above (no card, no email), so the dashboard shows real numbers. Then log in with "Forgot password" and the test mailbox.</p>
  <label>Email <input id="demoEmail" type="email"></label>
  <label>Plan <select id="demoTier"><option>explorer</option><option selected>patron</option><option>ambassador</option></select></label>
  <label>Billing <select id="demoPeriod"><option selected>monthly</option><option>annual</option></select></label>
  <label><input id="demoVip" type="checkbox" checked> Early Bird VIP</label>
  <p><button type="button" id="demoCreate">Create demo member</button></p>
</fieldset>
<fieldset><legend>Whole system</legend>
  <p>
    <button type="button" id="runBilling">Run billing now</button>
    <button type="button" id="runReconcile">Run reconciliation now</button>
  </p>
</fieldset>
<pre id="toolsOut">Results appear here.</pre>

<script>
  const $ = (id) => document.getElementById(id);
  const out = (value) => { $('out').textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2); };
  // Same key for retries of the same purchase; a new key after a final answer (04 §6).
  let key = crypto.randomUUID();
  const showKey = () => { $('key').textContent = key; };
  showKey();
  $('email').value = 'sandbox.tester+' + Date.now() + '@example.com';

  let config;
  // K10: the name on the card goes inside Accept.js's card data (as the Framer components do).
  const withName = (card, name) => (name.trim() ? Object.assign(card, { fullName: name.trim().slice(0, 64) }) : card);
  fetch('/v1/config/public').then((r) => r.json()).then((c) => {
    config = c;
    if (!c.authorizeNet) { out('Payments are off (PAYMENTS_ENABLED=false): no card form.'); return; }
    const s = document.createElement('script');
    s.src = c.authorizeNet.acceptJsUrl;
    s.charset = 'utf-8';
    s.onload = () => out('Ready. Environment: ' + c.authorizeNet.environment + ', enrollment open: ' + c.enrollmentOpen);
    document.head.appendChild(s);
  }).catch((e) => out('Could not load /v1/config/public: ' + e));

  $('form').addEventListener('submit', (event) => {
    event.preventDefault();
    out('Tokenizing the card with Accept.js…');
    Accept.dispatchData({
      authData: { clientKey: config.authorizeNet.clientKey, apiLoginID: config.authorizeNet.apiLoginId },
      cardData: withName({ cardNumber: $('cardNumber').value.replace(/\\s/g, ''), month: $('expMonth').value, year: $('expYear').value, cardCode: $('cardCode').value }, $('cardName').value),
    }, async (response) => {
      if (response.messages.resultCode === 'Error') { out({ acceptJsError: response.messages.message }); return; }
      out('Nonce received. Calling POST /v1/checkout…');
      const body = {
        tier: $('tier').value, period: $('period').value,
        member: ['email','firstName','lastName','dob','phone','addressLine1','city','state','zip']
          .reduce((m, f) => ({ ...m, [f]: $(f).value }), {}),
        consents: { version: 'v1', termsRulesRefund: $('c1').checked, ageResidency: $('c2').checked, recurringAuth: $('c3').checked },
        payment: { opaqueData: response.opaqueData, ...($('cardName').value.trim() ? { nameOnCard: $('cardName').value.trim() } : {}) },
      };
      const res = await fetch('/v1/checkout', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key, 'X-VFG-Client': 'framer' },
        body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => null);
      out({ httpStatus: res.status, body: json });
      const code = json && json.error && json.error.code;
      if (code !== 'PAYMENT_UNCONFIRMED' && code !== 'CHECKOUT_IN_PROGRESS') { key = crypto.randomUUID(); showKey(); }
      if (res.status === 201 || res.status === 202) $('loginEmail').value = body.member.email;
    });
  });

  // Login flow, exactly as the Framer LoginForm will call it.
  const call = async (method, path, body, target = 'loginOut') => {
    const res = await fetch(path, {
      method, credentials: 'include',
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-VFG-Client': 'framer' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch (_) {}
    $(target).textContent = JSON.stringify({ request: method + ' ' + path, httpStatus: res.status, body: json }, null, 2);
  };
  $('savePassword').onclick = () => call('POST', '/v1/auth/password/reset', { token: $('resetToken').value.trim(), password: $('newPassword').value });
  $('login').onclick = () => call('POST', '/v1/auth/login', { email: $('loginEmail').value, password: $('loginPassword').value });
  $('forgot').onclick = () => call('POST', '/v1/auth/password/forgot', { email: $('loginEmail').value });
  $('me').onclick = () => call('GET', '/v1/me');
  $('logout').onclick = () => call('POST', '/v1/auth/logout');
  $('changePassword').onclick = () => call('POST', '/v1/me/password', { currentPassword: $('currentPassword').value, newPassword: $('changedPassword').value });
  // Account actions (as the Framer ManageSubscription component will call them).
  const account = (method, path, body) => call(method, path, body, 'accountOut');
  $('subscription').onclick = () => account('GET', '/v1/me/subscription');
  $('cancelRenewal').onclick = () => account('POST', '/v1/me/subscription/cancel');
  $('resumeRenewal').onclick = () => account('POST', '/v1/me/subscription/resume');
  $('payNow').onclick = () => account('POST', '/v1/me/subscription/fix');
  const plan = () => ({ tier: $('newTier').value, period: $('newPeriod').value });
  $('previewChange').onclick = () => account('POST', '/v1/me/subscription/change/preview', plan());
  $('change').onclick = () => account('POST', '/v1/me/subscription/change', plan());
  $('undoChange').onclick = () => account('DELETE', '/v1/me/subscription/change');
  $('updateCard').onclick = () => {
    $('accountOut').textContent = 'Tokenizing the new card with Accept.js…';
    Accept.dispatchData({
      authData: { clientKey: config.authorizeNet.clientKey, apiLoginID: config.authorizeNet.apiLoginId },
      cardData: withName({ cardNumber: $('newCardNumber').value.replace(/\\s/g, ''), month: $('newExpMonth').value, year: $('newExpYear').value, cardCode: $('newCardCode').value }, $('newCardName').value),
    }, (response) => {
      if (response.messages.resultCode === 'Error') { $('accountOut').textContent = JSON.stringify({ acceptJsError: response.messages.message }, null, 2); return; }
      account('PUT', '/v1/me/payment-method', { opaqueData: response.opaqueData, ...($('newCardName').value.trim() ? { nameOnCard: $('newCardName').value.trim() } : {}) });
    });
  };

  // Waitlist, as the Framer WaitlistForm will call it (honeypot field vfg_hp).
  $('waitlistEmail').value = 'waitlist.tester+' + Date.now() + '@example.com';
  $('joinWaitlist').onclick = () => call('POST', '/v1/waitlist', {
    email: $('waitlistEmail').value, sourcePage: '/dev/checkout-kit',
    ...($('waitlistBot').checked ? { vfg_hp: 'bot' } : {}),
  }, 'waitlistOut');

  // Test tools.
  const tool = (method, path, body) => call(method, path, body, 'toolsOut');
  const toolEmail = () => $('toolEmail').value || $('loginEmail').value;
  $('inspect').onclick = () => tool('GET', '/dev/tools/inspect?email=' + encodeURIComponent(toolEmail()));
  $('preview').onclick = () => tool('GET', '/dev/tools/entries-preview?email=' + encodeURIComponent(toolEmail()) + '&asOf=' + $('asOf').value);
  $('makeDue').onclick = () => tool('POST', '/dev/tools/make-due', { email: toolEmail() });
  $('makeDue5').onclick = () => tool('POST', '/dev/tools/make-due', { email: toolEmail(), inDays: 5 });
  $('makeDue30').onclick = () => tool('POST', '/dev/tools/make-due', { email: toolEmail(), inDays: 30 });
  $('runBilling').onclick = () => { if (confirm('Charge the due sandbox renewals now?')) tool('POST', '/dev/tools/run-billing', {}); };
  $('runReconcile').onclick = () => tool('POST', '/dev/tools/run-reconcile', {});
  $('demoEmail').value = 'demo.member+' + Date.now() + '@example.com';
  $('demoCreate').onclick = () => tool('POST', '/dev/tools/demo-member', {
    email: $('demoEmail').value, tier: $('demoTier').value, period: $('demoPeriod').value,
    vip: $('demoVip').checked, asOf: $('asOf').value,
  });

  // Opened from an emailed link: /reset-password redirects here and the browser keeps the
  // #token=… fragment. Read it, then clear it from the address bar (as the real page must).
  const linkToken = new URLSearchParams(location.hash.slice(1)).get('token');
  if (linkToken) {
    $('resetToken').value = linkToken;
    history.replaceState(null, '', location.pathname);
    $('password').scrollIntoView();
    $('loginOut').textContent = 'Token filled in from the email link. Choose a password and click "Save password".';
  }
</script>
</body>
</html>`;
}
