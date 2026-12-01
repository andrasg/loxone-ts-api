/**
 * A command for a control, created by the control, e.g. SwitchControl.on(), and sent with LoxoneClient.control()
 */
class ControlCommand {
  constructor(
    /** The command, e.g. "on" */
    readonly command: string,
  ) {}

  /**
   * The command as sent to the Miniserver after "jdev/sps/io/"
   * @returns {string} e.g. "set/50"
   */
  toCommandString(): string {
    return this.command;
  }
}

export default ControlCommand;
