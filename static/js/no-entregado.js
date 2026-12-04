// Entregas que no se pudieron hacer: solo el motivo, sin fotos. Se guardan en la misma
// cola del teléfono y se mandan a /api/no_entregado (no toca Salesforce ni avisa al
// cliente). Lo usan la página y el Service Worker; el servidor reconoce el job_id, así
// que mandarlo dos veces no lo duplica.
//
// Estado propio ('ne_pendiente') a propósito: upload-core.js da por subido cualquier job
// 'queued' sin fotos, y un teléfono con la versión anterior en caché lo perdería.
(function (global) {
  const PENDIENTE = 'ne_pendiente';
  const TOPE_MS = 30000;

  async function guardar({ orders, motivo, conductor }) {
    await global.UploadQueue.getAllJobs(); // crea la base si el teléfono es nuevo
    const ahora = Date.now();
    const job = {
      job_id: global.crypto && global.crypto.randomUUID
        ? global.crypto.randomUUID() : 'id-' + ahora + '-' + Math.random().toString(16).slice(2),
      tipo: 'no_entregado', status: PENDIENTE, orders, motivo, conductor,
      photos: [], created_at: ahora, updated_at: ahora, result: null, error: null,
    };
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('entregas_queue');
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const tx = req.result.transaction('jobs', 'readwrite');
        tx.objectStore('jobs').put(job);
        tx.oncomplete = () => { req.result.close(); resolve(); };
        tx.onerror = tx.onabort = () => reject(tx.error);
      };
    });
    return job;
  }

  // Lanza error si algo quedó sin enviar, para que se reintente.
  async function enviarPendientes() {
    const jobs = (await global.UploadQueue.getAllJobs()).filter((j) => j.status === PENDIENTE);
    let fallo = null;
    for (const job of jobs) {
      const ctrl = new AbortController();
      const corte = setTimeout(() => ctrl.abort(), TOPE_MS);
      try {
        const res = await fetch('/api/no_entregado', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctrl.signal,
          body: JSON.stringify({
            job_id: job.job_id, ops: job.orders.map((o) => o.raw),
            cliente: job.orders[0].client_name || '', motivo: job.motivo,
            conductor: job.conductor || '', momento: job.created_at,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok) {
          await global.UploadQueue.updateJobStatus(job.job_id, 'done', { error: null });
        } else if (res.status === 400) {
          await global.UploadQueue.updateJobStatus(job.job_id, 'error', { error: data.error || 'Datos incompletos' });
        } else {
          throw new Error('El servidor no respondió bien (' + res.status + ')');
        }
      } catch (e) {
        fallo = e;
        await global.UploadQueue.updateJobStatus(job.job_id, PENDIENTE, { error: 'Sin conexión con el servidor' });
      } finally {
        clearTimeout(corte);
      }
    }
    if (fallo) throw fallo;
  }

  global.NoEntregado = { PENDIENTE, guardar, enviarPendientes };
})(self);
