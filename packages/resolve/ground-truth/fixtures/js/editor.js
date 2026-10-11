// Two classes declare `save`, so the field's type is the only thing that says
// which one `this.draft.save()` reaches -- the plan's `this.seed.save()` case.
class Draft {
  save() {
    return 'draft';
  }
}

class Record {
  save() {
    return 'record';
  }
}

export class Editor {
  constructor() {
    this.draft = new Draft();
  }

  publish() {
    return this.draft.save();
  }

  store(thing) {
    if (thing instanceof Record) {
      // Certain inside the guard, and nowhere else.
      return thing.save();
    }
    return null;
  }
}
