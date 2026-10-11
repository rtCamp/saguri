// The Backbone-era shape: an object literal handed to a view factory, its
// members called through `this`. Nothing declared symbols for these, so a call
// two lines below the declaration had no target at all.
export const Player = Backbone.View.extend({
  render: function () {
    this.removePlayer();
    return this;
  },

  removePlayer: function (track) {
    return track;
  },

  scale: function (value, sizer) {
    // `Math` is not in the index and never will be. Without saying so, this
    // reached the `round` declared below it -- the only one in the file, which
    // is all the same-file rung asks.
    return Math.round(value * sizer);
  },

  round: function (num) {
    return num;
  },

  // A member of no named type is reachable in this file and nowhere else:
  // `find` here must not become the answer for `$( x ).find( '.item' )` in
  // another file, which is what reaching it globally did.
  find: function (selector) {
    return selector;
  },
});
