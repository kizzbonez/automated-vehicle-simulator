// Loads TensorFlow.js for server-side training. Uses the native tfjs-node
// backend when it is installed (faster), otherwise the pure-JavaScript CPU
// backend, which is plenty for this small network.

type Tf = typeof import('@tensorflow/tfjs');

let loading: Promise<{ tf: Tf; backend: string }> | null = null;

export function getTf(): Promise<{ tf: Tf; backend: string }> {
  if (!loading) {
    loading = (async () => {
      const nativeName = '@tensorflow/tfjs-node';
      try {
        const tf = (await import(nativeName)) as Tf;
        await tf.ready();
        return { tf, backend: 'tfjs-node (native TensorFlow)' };
      } catch {
        const tf = await import('@tensorflow/tfjs');
        await tf.setBackend('cpu');
        await tf.ready();
        return { tf, backend: 'tfjs (pure JavaScript CPU backend)' };
      }
    })();
  }
  return loading;
}
