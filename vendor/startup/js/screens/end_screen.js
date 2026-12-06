const { Yellow, Info } = require('../helpers/messages');

function endScreen() {
  Yellow('=== EVLAAR RUST ===');
  Info('Starting your Rust server now...');
}

module.exports = { endScreen };
