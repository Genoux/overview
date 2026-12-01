// One confirm dialog for every destructive action: what will happen, then cancel and the action. Focus starts on
// cancel, so a stray Enter destroys nothing; Esc and a click outside cancel; focus goes back where it was.
const $ = (id) => document.getElementById(id);
let settle = null;

/** Asks before `action`. Resolves true only if the owner chose it. */
export function confirmAction({ title, body, action }) {
  if (settle) settle(false);
  const before = document.activeElement;
  $('confirm-title').textContent = title;
  $('confirm-body').textContent = body;
  $('confirm-yes').textContent = action;
  $('confirm-backdrop').hidden = false; $('confirm').hidden = false;
  $('confirm-no').focus();
  return new Promise((resolve) => {
    settle = (yes) => {
      settle = null;
      $('confirm').hidden = true; $('confirm-backdrop').hidden = true;
      if (before && before.isConnected && before.focus) before.focus();
      resolve(yes);
    };
  });
}

$('confirm').addEventListener('click', (e) => { const b = e.target.closest('[data-confirm]'); if (b && settle) settle(b.dataset.confirm === 'yes'); });
$('confirm-backdrop').addEventListener('click', () => { if (settle) settle(false); });
$('confirm').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (settle) settle(false); return; }
  // two buttons: Tab goes between them and never leaves the dialog
  if (e.key === 'Tab') { e.preventDefault(); (document.activeElement === $('confirm-no') ? $('confirm-yes') : $('confirm-no')).focus(); }
});
