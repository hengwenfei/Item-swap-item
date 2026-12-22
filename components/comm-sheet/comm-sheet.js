Component({
  properties: {
    show: { type: Boolean, value: false },
    list: { type: Array, value: [] },
    max: { type: Number, value: 3 }
  },
  methods: {
    noop: function () {},
    onClose: function () { this.triggerEvent('close'); },
    onSelect: function (e) {
      this.triggerEvent('select', { id: e.currentTarget.dataset.id });
    },
    onAdd: function () { this.triggerEvent('add'); }
  }
});
