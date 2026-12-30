import type { DirListing } from "./types";

// A short-lived view cache. Transfer planning and file operations always read live data.
export class DirectoryCache {
  private data = new Map<string, { listing: DirListing; expires: number }>();
  private pending = new Map<string, Promise<DirListing>>();
  private size = 0;

  clear() {
    this.pending.clear();
    this.data.clear();
    this.size = 0;
  }

  invalidate(key: string) {
    this.pending.delete(key);
    this.remove(key);
  }

  invalidateWhere(matches: (key: string) => boolean) {
    for (const key of new Set([...this.data.keys(), ...this.pending.keys()])) {
      if (matches(key)) this.invalidate(key);
    }
  }

  read(key: string, load: () => Promise<DirListing>, reuse = true) {
    if (!reuse) this.invalidate(key);
    const hit = this.data.get(key);
    if (hit && hit.expires > Date.now()) {
      this.data.delete(key);
      this.data.set(key, hit);
      return Promise.resolve(hit.listing);
    }
    const pending = this.pending.get(key);
    if (pending) return pending;
    const request = load().then(listing => {
      if (this.pending.get(key) !== request) return listing;
      this.remove(key);
      if (listing.entries.length <= 20000) {
        this.data.set(key, { listing, expires: Date.now() + 5000 });
        this.size += listing.entries.length;
        while (this.size > 20000 || this.data.size > 12) this.remove(this.data.keys().next().value!);
      }
      return listing;
    }).finally(() => {
      if (this.pending.get(key) === request) this.pending.delete(key);
    });
    this.pending.set(key, request);
    return request;
  }

  private remove(key: string) {
    this.size -= this.data.get(key)?.listing.entries.length ?? 0;
    this.data.delete(key);
  }
}
