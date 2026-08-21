// Two classes declare `save`, so only the return type of `make` says which one
// these calls reach.
class Seed {
  save() {
    return 'seed';
  }
}

class Weed {
  save() {
    return 'weed';
  }
}

function make(): Seed {
  return new Seed();
}

export function run() {
  const seed = make();
  seed.save();

  // The receiver is the call itself.
  return make().save();
}
