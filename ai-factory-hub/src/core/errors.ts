/** An expected, client-visible failure. The HTTP layer maps `status` straight to the response. */
export class HubError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409;

  constructor(status: 400 | 401 | 403 | 404 | 409, message: string) {
    super(message);
    this.name = "HubError";
    this.status = status;
  }
}
