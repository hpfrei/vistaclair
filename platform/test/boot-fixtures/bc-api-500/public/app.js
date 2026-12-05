apiFetch('api/items').then((items) => { document.getElementById('app').textContent = items.length; })
  .catch((err) => { document.getElementById('app').textContent = 'failed: ' + err.message; });
