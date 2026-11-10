// app.js — progressive enhancement (all forms work without JS).
'use strict';
document.addEventListener('DOMContentLoaded', () => {
  // auto-dismiss flashes
  document.querySelectorAll('.flash').forEach((el) => {
    setTimeout(() => { el.style.transition = 'opacity .5s'; el.style.opacity = '0';
      setTimeout(() => el.remove(), 600); }, 6000);
  });
  // confirm manual unlock
  document.querySelectorAll('form[action*="/unlock"]').forEach((f) => {
    f.addEventListener('submit', (e) => {
      if (!confirm('Manually unlock this deliverable? This bypasses the payment check and will be audited.')) {
        e.preventDefault();
      }
    });
  });
});
