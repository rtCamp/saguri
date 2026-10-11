import { slugify } from './lib/util.js';

class App {
  constructor(title) {
    this.title = title;
  }

  run() {
    slugify(this.title);
    this.helper();

    // Runtime globals: external by nature, not a gap in the index.
    Math.round(1.2);
    console.log(this.title);
  }

  helper() {}
}

export function boot(options) {
  const app = new App(options.title);
  app.run();
}
