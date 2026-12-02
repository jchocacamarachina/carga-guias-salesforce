// Subida de entregas a /start_upload. La usan la página (subida inmediata al tocar
// "Subir") y el Service Worker (respaldo en segundo plano cuando no hay señal).
// Antes solo subía el Service Worker: si se quedaba colgado en una subida, Android no
// dejaba entrar la versión nueva y todo lo demás esperaba detrás, con la entrega en
// "Subiendo…" aunque el teléfono tuviera internet.
//
// Si la página y el Service Worker mandan el mismo job a la vez, el servidor lo
// reconoce por job_id: responde 409 mientras lo procesa y el resultado guardado
// después, así que no se duplica.
(function (global) {
  const TOPE_MS = 200000; // por encima de los 180 s de gunicorn

  // Jobs que este contexto (página o Service Worker) está subiendo ahora.
  const enVuelo = new Set();

  function buildFormData(job) {
    const fd = new FormData();
    fd.append('job_id', job.job_id);
    fd.append('order_numbers_json', JSON.stringify(job.orders.map((o) => o.raw)));
    if (job.conductor) fd.append('conductor', job.conductor);
    job.photos.forEach((p) => fd.append('photos', p.blob, p.name));
    return fd;
  }

  // onStatus(jobId, status, extra): avisa cada cambio (la página repinta la cola, el
  // Service Worker se lo transmite a las pestañas abiertas).
  async function uploadJob(job, onStatus) {
    const setStatus = async (status, extra = {}) => {
      await global.UploadQueue.updateJobStatus(job.job_id, status, extra);
      if (onStatus) { try { await onStatus(job.job_id, status, extra); } catch (e) { /* solo UI */ } }
    };

    if (!job.photos || !job.photos.length) {
      // Job ya subido cuyas fotos se liberaron: nada que reenviar.
      await setStatus('done', { error: null });
      return;
    }

    await setStatus('uploading');

    const ctrl = new AbortController();
    const corte = setTimeout(() => ctrl.abort(), TOPE_MS);
    let res, data;
    try {
      res = await fetch('/start_upload', { method: 'POST', body: buildFormData(job), signal: ctrl.signal });
    } catch (networkErr) {
      await setStatus('queued');
      throw networkErr; // sin red o sin respuesta: queda en cola para el reintento
    } finally {
      clearTimeout(corte);
    }

    try {
      data = await res.json();
    } catch (e) {
      data = null; // respuesta no-JSON (proxy, error de plataforma): se decide por el status
    }

    if (res.ok && data && data.success) {
      await setStatus('done', {
        result: data.result || null,
        error: null,
        photo_count: job.photos.length,
        photos: [], // libera los blobs del teléfono; el job queda como comprobante
      });
      return;
    }

    const msg = (data && data.error) || ('HTTP ' + res.status);

    // 409 = el servidor ya está procesando este mismo job: transitorio, esperar.
    // Otro 4xx (400 validación, 413 muy grande, 422 orden inexistente / clientes
    // distintos) = no se arregla reintentando, mostrarlo como error al repartidor.
    // 5xx = transitorio (Salesforce caído, worker reiniciado): reintentar.
    const esPermanente = res.status !== 409 && res.status >= 400 && res.status < 500;
    if (esPermanente) {
      await setStatus('error', { error: msg, photo_count: job.photos.length });
      return;
    }

    await setStatus('queued', { error: msg });
    throw new Error(msg);
  }

  // Sube todo lo pendiente. Lanza el último error si algo quedó sin subir, para que
  // quien llama (Background Sync, la página) sepa que hay que reintentar.
  async function drainQueue(onStatus) {
    const pending = await global.UploadQueue.getJobsToUpload();
    let lastError = null;
    for (const job of pending) {
      if (enVuelo.has(job.job_id)) continue;
      enVuelo.add(job.job_id);
      try {
        await uploadJob(job, onStatus);
      } catch (err) {
        lastError = err;
      } finally {
        enVuelo.delete(job.job_id);
      }
    }
    if (lastError) throw lastError;
  }

  global.UploadCore = { uploadJob, drainQueue };
})(self);
