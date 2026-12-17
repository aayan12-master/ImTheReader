let configured = false;

export async function ensurePdfWorker() {
  const pdfjsLib = await import('pdfjs-dist');
  if (!configured) {
    const workerModule = await import(
      'pdfjs-dist/build/pdf.worker.min.mjs?url'
    );
    pdfjsLib.GlobalWorkerOptions.workerSrc = workerModule.default;
    configured = true;
  }
  return pdfjsLib;
}
