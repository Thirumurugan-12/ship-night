/**
 * The crew will not do this on purpose (as opposed to a transient failure worth retrying):
 * a tag already on another commit, Tirion editing files it was not allowed to, a gate that
 * stays red. The step is marked `refused` and the morning brief says why.
 */
export class RefusedError extends Error {
  override readonly name = 'RefusedError';
}
