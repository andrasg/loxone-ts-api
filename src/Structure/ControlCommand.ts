/**
 * A command for a control, created by the control, e.g. SwitchControl.on(), and sent with LoxoneClient.control()
 */
class ControlCommand {
  constructor(
    /** The uuidAction of the control */
    readonly uuidAction: string,
    /** The command, e.g. "on" */
    readonly command: string,
  ) {}

  /**
   * The command as sent to the Miniserver after "jdev/sps/io/"
   * @returns {string} e.g. "<uuidAction>/on"
   */
  toString(): string {
    return `${this.uuidAction}/${this.command}`;
  }
}

export default ControlCommand;
