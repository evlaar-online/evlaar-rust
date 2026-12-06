const { Yellow, Info } = require('../helpers/messages');

function splash() {
  Yellow('=== EVLAAR RUST ===');
  Info('Version 2.2');
  Info('Starting now...');
}

module.exports = { splash };
