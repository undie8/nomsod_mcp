/**
 * Plain-text-only DOM client script for Main's `/mini/*` lifecycle proxy (`main-mini-proxy`).
 * Every untrusted tenant/user/cluster field is assigned strictly via `textContent` and
 * `document.createElement` (zero HTML string injection, zero native browser dialogs).
 */
export const MAIN_MINI_PROXY_CLIENT_SCRIPT = `(function(){
  'use strict';
  var dataEl = document.getElementById('nomsodMiniProxyData');
  var state = dataEl ? JSON.parse(dataEl.textContent || '{}') : {};
  var root = document.getElementById('miniProxyRoot');
  var toastEl = document.getElementById('toast');
  var dlgBackdrop = document.getElementById('dialogBackdrop');
  var dlgTitle = document.getElementById('dialogTitle');
  var dlgMsg = document.getElementById('dialogMsg');
  var dlgInputWrap = document.getElementById('dialogInputWrap');
  var dlgInput = document.getElementById('dialogInput');
  var dlgCancel = document.getElementById('dialogCancelBtn');
  var dlgConfirm = document.getElementById('dialogConfirmBtn');
  var toastTimer = null;

  function el(tag, className, text){
    var node = document.createElement(tag);
    if(className) node.className = className;
    if(text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node){
    while(node.firstChild) node.removeChild(node.firstChild);
  }

  function showToast(msg){
    if(!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    if(toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function(){ toastEl.classList.remove('show'); }, 3200);
  }

  function openDialog(opts){
    return new Promise(function(resolve){
      if(!dlgBackdrop){ resolve(null); return; }
      dlgTitle.textContent = opts.title || 'Confirm';
      dlgMsg.textContent = opts.message || '';
      var hasInput = Boolean(opts.inputPlaceholder || opts.requireInput);
      dlgInputWrap.classList.toggle('is-hidden', !hasInput);
      dlgInput.value = opts.defaultValue || '';
      dlgInput.placeholder = opts.inputPlaceholder || '';
      dlgConfirm.textContent = opts.confirmLabel || 'Confirm';
      dlgBackdrop.classList.add('open');
      if(hasInput) dlgInput.focus(); else dlgConfirm.focus();

      function cleanup(result){
        dlgBackdrop.classList.remove('open');
        dlgCancel.removeEventListener('click', onCancel);
        dlgConfirm.removeEventListener('click', onConfirm);
        dlgBackdrop.removeEventListener('click', onBackdrop);
        resolve(result);
      }
      function onCancel(){ cleanup(null); }
      function onBackdrop(ev){ if(ev.target === dlgBackdrop) cleanup(null); }
      function onConfirm(){
        var val = dlgInput.value.trim();
        if(opts.requireInput && !val){
          dlgInput.focus();
          return;
        }
        if(opts.matchText && val !== opts.matchText){
          showToast('Type exact value: ' + opts.matchText);
          dlgInput.focus();
          return;
        }
        cleanup(hasInput ? val : true);
      }
      dlgCancel.addEventListener('click', onCancel);
      dlgConfirm.addEventListener('click', onConfirm);
      dlgBackdrop.addEventListener('click', onBackdrop);
    });
  }

  function postJson(url, body){
    return fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/json',
        'x-nomsod-action': '1'
      },
      body: JSON.stringify(body || {})
    }).then(function(r){
      return r.json().then(function(data){
        if(!r.ok) throw new Error((data && (data.message || data.error)) || ('HTTP ' + r.status));
        return data;
      });
    });
  }

  function badgeClass(status){
    if(status === 'active' || status === 'managed') return 'mini-badge mini-badge-ok';
    if(status === 'revoked' || status === 'disabled') return 'mini-badge mini-badge-revoked';
    return 'mini-badge mini-badge-warn';
  }

  function makeExternalLink(href, label){
    var a = el('a', 'btn-link', label);
    a.setAttribute('href', href);
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
    return a;
  }

  function makeLocalLink(href, label){
    var a = el('a', 'btn-link', label);
    a.setAttribute('href', href);
    return a;
  }

  function copyValue(text, label){
    if(navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(text).then(function(){
        showToast('Copied ' + label);
      }).catch(function(){
        showToast('Unable to copy ' + label);
      });
      return;
    }
    showToast(text);
  }

  function makeShareRow(label, href, copyLabel){
    var row = el('div', 'mini-user-row');
    var info = el('div', 'mini-user-info');
    info.appendChild(el('div', 'mini-user-title', label));
    info.appendChild(el('div', 'mini-user-meta mini-mono', href));
    row.appendChild(info);
    var actions = el('div', 'mini-user-actions');
    var copyBtn = el('button', 'status-btn', copyLabel || 'Copy');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', function(){ copyValue(href, label); });
    actions.appendChild(copyBtn);
    actions.appendChild(makeExternalLink(href, 'Open'));
    row.appendChild(actions);
    return row;
  }

  function adminClusterUrl(userId, clusterId){
    var base = (state.adminMiniPublicUrl || 'https://admin-mini.nomsod.net').replace(/\\/+$/, '');
    if(userId && clusterId) return base + '/u/' + encodeURIComponent(userId) + '/c/' + encodeURIComponent(clusterId);
    if(userId) return base + '/u/' + encodeURIComponent(userId);
    return base;
  }

  function reloadFromApi(){
    var target = state.selectedUserId
      ? '/mini/api/users/' + encodeURIComponent(state.selectedUserId)
      : '/mini/api/users';
    return fetch(target, { credentials: 'same-origin' })
      .then(function(r){ return r.json().then(function(d){ return { ok: r.ok, d: d }; }); })
      .then(function(res){
        if(!res.ok) throw new Error((res.d && res.d.error) || 'load_failed');
        if(state.selectedUserId){
          state.users = res.d.user ? [res.d.user] : [];
        } else {
          state.users = Array.isArray(res.d.users) ? res.d.users : [];
        }
        state.error = null;
        render();
      })
      .catch(function(err){
        showToast(err.message || 'Refresh failed');
      });
  }

  function renderClusterRow(user, c){
    var row = el('div', 'mini-user-row');
    var info = el('div', 'mini-user-info');
    var title = el('div', 'mini-user-title');
    title.appendChild(el('span', '', c.displayName || c.slug));
    title.appendChild(el('span', badgeClass(c.effectiveStatus), c.effectiveStatus));
    title.appendChild(el('span', badgeClass(c.accessMode), 'access: ' + c.accessMode));
    info.appendChild(title);
    var metaText = c.clusterId + ' · slug=' + c.slug + ' · devices ' + c.onlineDeviceCount + '/' + c.activeDeviceCount + ' (max ' + (c.quotas ? c.quotas.maxDevices : 0) + ')';
    info.appendChild(el('div', 'mini-user-meta', metaText));
    row.appendChild(info);

    var actions = el('div', 'mini-user-actions');
    actions.appendChild(makeLocalLink('/mini/' + encodeURIComponent(user.userId) + '/' + encodeURIComponent(c.clusterId), 'Open Workspace'));
    if(c.status !== 'revoked'){
      var nextStatus = c.status === 'suspended' ? 'active' : 'suspended';
      var toggleBtn = el('button', 'status-btn', c.status === 'suspended' ? 'Resume' : 'Suspend');
      toggleBtn.type = 'button';
      toggleBtn.addEventListener('click', function(){
        openDialog({
          title: (nextStatus === 'suspended' ? 'Suspend' : 'Resume') + ' workspace ' + c.slug,
          message: 'Enter an optional operator reason for workspace ' + c.clusterId + '.',
          inputPlaceholder: 'Reason (optional)',
          confirmLabel: nextStatus === 'suspended' ? 'Suspend' : 'Resume'
        }).then(function(reason){
          if(reason === null) return;
          postJson('/mini/api/users/' + encodeURIComponent(user.userId) + '/clusters/' + encodeURIComponent(c.clusterId) + '/status', { status: nextStatus, reason: reason || undefined })
            .then(function(){ showToast('Workspace updated'); return reloadFromApi(); })
            .catch(function(e){ showToast(e.message); });
        });
      });
      actions.appendChild(toggleBtn);

      var quotaBtn = el('button', 'status-btn', 'Quotas');
      quotaBtn.type = 'button';
      quotaBtn.addEventListener('click', function(){
        openDialog({
          title: 'Set max devices for ' + c.slug,
          message: 'Current limit: ' + (c.quotas ? c.quotas.maxDevices : 0) + ' devices.',
          inputPlaceholder: 'Max devices integer',
          defaultValue: String(c.quotas ? c.quotas.maxDevices : 2),
          requireInput: true,
          confirmLabel: 'Save Quota'
        }).then(function(val){
          if(val === null) return;
          var n = parseInt(val, 10);
          if(!isFinite(n) || n < 1){ showToast('Invalid maxDevices'); return; }
          postJson('/mini/api/users/' + encodeURIComponent(user.userId) + '/clusters/' + encodeURIComponent(c.clusterId) + '/quotas', { maxDevices: n })
            .then(function(){ showToast('Quotas updated'); return reloadFromApi(); })
            .catch(function(e){ showToast(e.message); });
        });
      });
      actions.appendChild(quotaBtn);

      var revDevBtn = el('button', 'status-btn', 'Revoke Device');
      revDevBtn.type = 'button';
      revDevBtn.addEventListener('click', function(){
        openDialog({
          title: 'Revoke device in ' + c.slug,
          message: 'Enter the innerDeviceId to revoke immediately.',
          inputPlaceholder: 'innerDeviceId',
          requireInput: true,
          confirmLabel: 'Revoke Device'
        }).then(function(innerDeviceId){
          if(innerDeviceId === null) return;
          postJson('/mini/api/users/' + encodeURIComponent(user.userId) + '/clusters/' + encodeURIComponent(c.clusterId) + '/device/revoke', { innerDeviceId: innerDeviceId })
            .then(function(){ showToast('Device revoked'); return reloadFromApi(); })
            .catch(function(e){ showToast(e.message); });
        });
      });
      actions.appendChild(revDevBtn);

      if(c.accessMode !== 'disabled'){
        var downBtn = el('button', 'status-btn', 'Disable Access');
        downBtn.type = 'button';
        downBtn.addEventListener('click', function(){
          openDialog({
            title: 'Downgrade admin accessMode to disabled',
            message: 'Downgrades are one-way from remote admin. Only the tenant owner can re-enable access.',
            confirmLabel: 'Disable Access'
          }).then(function(ok){
            if(!ok) return;
            postJson('/mini/api/users/' + encodeURIComponent(user.userId) + '/clusters/' + encodeURIComponent(c.clusterId) + '/access-mode', { accessMode: 'disabled' })
              .then(function(){ showToast('Access mode set to disabled'); return reloadFromApi(); })
              .catch(function(e){ showToast(e.message); });
          });
        });
        actions.appendChild(downBtn);
      }

      var revBtn = el('button', 'status-btn status-btn-reopen', 'Revoke');
      revBtn.type = 'button';
      revBtn.addEventListener('click', function(){
        openDialog({
          title: 'Revoke workspace ' + c.slug,
          message: 'Type the workspace ID (' + c.clusterId + ') to permanently revoke it.',
          inputPlaceholder: c.clusterId,
          requireInput: true,
          matchText: c.clusterId,
          confirmLabel: 'Revoke Workspace'
        }).then(function(val){
          if(val === null) return;
          postJson('/mini/api/users/' + encodeURIComponent(user.userId) + '/clusters/' + encodeURIComponent(c.clusterId) + '/status', { status: 'revoked', reason: 'Revoked from Main lifecycle panel' })
            .then(function(){ showToast('Workspace revoked'); return reloadFromApi(); })
            .catch(function(e){ showToast(e.message); });
        });
      });
      actions.appendChild(revBtn);
    }
    row.appendChild(actions);
    return row;
  }

  function renderUserCard(user){
    var card = el('section', 'mini-card');
    var head = el('div', 'mini-card-head');
    var info = el('div', 'mini-user-info');
    var title = el('div', 'mini-user-title');
    title.appendChild(el('span', '', user.displayName || user.email));
    title.appendChild(el('span', badgeClass(user.status), user.status));
    info.appendChild(title);
    info.appendChild(el('div', 'mini-user-meta', user.email + ' · ' + user.userId + ' · google_sub=' + (user.googleSubBound ? 'bound' : 'pending')));
    head.appendChild(info);

    var actions = el('div', 'mini-user-actions');
    if(!state.selectedUserId){
      actions.appendChild(makeLocalLink('/mini/' + encodeURIComponent(user.userId), 'Focus'));
    }

    var addBtn = el('button', 'status-btn', '+ Workspace');
    addBtn.type = 'button';
    addBtn.addEventListener('click', function(){
      openDialog({
        title: 'Create workspace for ' + user.email,
        message: 'Enter a lowercase slug for the new workspace (e.g. work).',
        inputPlaceholder: 'work',
        requireInput: true,
        confirmLabel: 'Create'
      }).then(function(slug){
        if(slug === null) return;
        postJson('/mini/api/users/' + encodeURIComponent(user.userId) + '/clusters', { slug: slug })
          .then(function(){ showToast('Workspace created'); return reloadFromApi(); })
          .catch(function(e){ showToast(e.message); });
      });
    });
    actions.appendChild(addBtn);

    if(user.status !== 'revoked'){
      var nextStatus = user.status === 'suspended' ? 'active' : 'suspended';
      var stBtn = el('button', 'status-btn', user.status === 'suspended' ? 'Resume User' : 'Suspend User');
      stBtn.type = 'button';
      stBtn.addEventListener('click', function(){
        openDialog({
          title: (nextStatus === 'suspended' ? 'Suspend' : 'Resume') + ' ' + user.email,
          message: 'Enter an optional reason.',
          inputPlaceholder: 'Reason (optional)',
          confirmLabel: 'Apply'
        }).then(function(reason){
          if(reason === null) return;
          postJson('/mini/api/users/' + encodeURIComponent(user.userId) + '/status', { status: nextStatus, reason: reason || undefined })
            .then(function(){ showToast('User updated'); return reloadFromApi(); })
            .catch(function(e){ showToast(e.message); });
        });
      });
      actions.appendChild(stBtn);

      var resetBtn = el('button', 'status-btn', 'Reset Sub');
      resetBtn.type = 'button';
      resetBtn.addEventListener('click', function(){
        openDialog({
          title: 'Reset Google sub binding for ' + user.email,
          message: 'Provide a reason for allowing a temporary re-bind window.',
          inputPlaceholder: 'Operator reason',
          requireInput: true,
          confirmLabel: 'Reset Sub'
        }).then(function(reason){
          if(reason === null) return;
          postJson('/mini/api/users/' + encodeURIComponent(user.userId) + '/reset-sub', { reason: reason })
            .then(function(){ showToast('Google sub reset'); return reloadFromApi(); })
            .catch(function(e){ showToast(e.message); });
        });
      });
      actions.appendChild(resetBtn);
    }

    head.appendChild(actions);
    card.appendChild(head);

    var clusters = Array.isArray(user.clusters) ? user.clusters : [];
    if(state.selectedClusterId){
      clusters = clusters.filter(function(c){ return c.clusterId === state.selectedClusterId; });
    }
    if(clusters.length === 0){
      card.appendChild(el('div', 'mini-card-sub', 'No matching workspaces.'));
    } else {
      clusters.forEach(function(c){ card.appendChild(renderClusterRow(user, c)); });
    }
    return card;
  }

  function renderInviteCard(){
    var card = el('section', 'mini-card');
    var head = el('div', 'mini-card-head');
    var wrap = el('div', '');
    wrap.appendChild(el('h2', 'mini-card-title', 'Invite Tenant User'));
    wrap.appendChild(el('div', 'mini-card-sub', 'Create a tenant account and initial workspace (default max 5 devices). Share the download link below — invited users install the app and sign in directly with Google.'));
    head.appendChild(wrap);
    card.appendChild(head);

    var form = el('form', 'mini-form-grid');
    function field(id, labelText, type, placeholder){
      var f = el('div', 'mini-field');
      var lbl = el('label', '', labelText);
      lbl.setAttribute('for', id);
      var inp = el('input', 'mini-input');
      inp.id = id;
      inp.type = type;
      inp.required = true;
      inp.placeholder = placeholder;
      f.appendChild(lbl);
      f.appendChild(inp);
      return { wrap: f, input: inp };
    }
    var fEmail = field('proxyInviteEmail', 'Google Email', 'email', 'user@example.com');
    var fName = field('proxyInviteName', 'Display Name', 'text', 'Display name');
    var fSlug = field('proxyInviteSlug', 'Initial Workspace Slug', 'text', 'home');
    var btnWrap = el('div', 'mini-field');
    var submit = el('button', 'btn-primary', 'Invite User');
    submit.type = 'submit';
    btnWrap.appendChild(submit);
    form.appendChild(fEmail.wrap);
    form.appendChild(fName.wrap);
    form.appendChild(fSlug.wrap);
    form.appendChild(btnWrap);

    form.addEventListener('submit', function(ev){
      ev.preventDefault();
      postJson('/mini/api/users', {
        email: fEmail.input.value.trim(),
        displayName: fName.input.value.trim(),
        initialSlug: fSlug.input.value.trim()
      }).then(function(){
        fEmail.input.value = '';
        fName.input.value = '';
        fSlug.input.value = '';
        showToast('User invited');
        return reloadFromApi();
      }).catch(function(e){ showToast(e.message); });
    });
    card.appendChild(form);
    var miniBase = (state.miniPublicBaseUrl || 'https://mini.nomsod.net').replace(/\\/+$/, '');
    card.appendChild(makeShareRow('Setup Download Link', miniBase + '/download', 'Copy Link'));
    card.appendChild(makeShareRow('Web Portal', miniBase + '/portal', 'Copy'));
    return card;
  }

  function render(){
    if(!root) return;
    clear(root);
    if(!state.configured){
      var box = el('div', 'mini-empty-panel');
      box.appendChild(el('h2', '', 'Nomsod Mini federation is not configured'));
      box.appendChild(el('p', '', 'Configure signed Admin RPC keys on this Main hub, or manage tenants directly on Mini Admin.'));
      box.appendChild(makeExternalLink(adminClusterUrl(state.selectedUserId, state.selectedClusterId), 'Open Mini Admin'));
      root.appendChild(box);
      return;
    }
    if(state.error){
      var notice = el('div', 'mini-notice', 'Unable to load Nomsod Mini inventory (' + state.error + '). Use direct Mini Admin origin if needed. ');
      notice.appendChild(makeExternalLink(adminClusterUrl(state.selectedUserId, state.selectedClusterId), 'Open Mini Admin'));
      root.appendChild(notice);
    }
    if(!state.selectedUserId){
      root.appendChild(renderInviteCard());
    }
    var users = Array.isArray(state.users) ? state.users : [];
    if(users.length === 0 && !state.error){
      root.appendChild(el('div', 'mini-card-sub', 'No tenant users found.'));
      return;
    }
    users.forEach(function(u){ root.appendChild(renderUserCard(u)); });
  }

  render();
})();`;
