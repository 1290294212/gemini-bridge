// Local no-op logger: converters need no Electron process or persistent logs.
module.exports = Object.freeze({ info() {}, warn() {}, error() {}, debug() {} });
