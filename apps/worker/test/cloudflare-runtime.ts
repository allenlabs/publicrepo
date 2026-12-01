/** Unit tests use only class construction; the real runtime suite uses workerd. */
export class WorkerEntrypoint<Env = unknown> {
  constructor(protected ctx: unknown, protected env: Env) {}
}
export class DurableObject<Env = unknown> extends WorkerEntrypoint<Env> {}
