/**
 * "Last request wins": responses that arrive after a newer request was started are dropped, so
 * a slow, older response can never overwrite newer state (out-of-order safety).
 */
export class LatestOnly {
  private token = 0;

  async run<T>(loader: () => Promise<T>, apply: (value: T) => void): Promise<boolean> {
    const mine = ++this.token;
    const value = await loader();
    if (mine !== this.token) return false;
    apply(value);
    return true;
  }
}
