/**
 * A command for a control, created by Control.command(), and sent to the control with LoxoneClient.control()
 */
class ControlCommand {
  constructor(
    /** The command, e.g. "on" */
    readonly command: string,
  ) {}

  /**
   * The command as sent to the Miniserver after "jdev/sps/io/<uuid>/"
   * @returns {string} e.g. "set/50"
   */
  toCommandString(): string {
    return this.command;
  }
}

export default ControlCommand;
