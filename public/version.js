'use strict';

fetch('/api/version').then(response => response.json()).then(build => {
  document.querySelector('[data-version]').textContent = 'v' + build.version + (build.revision ? ' · ' + build.revision.slice(0, 8) : '');
}).catch(() => {});
