import Control from '../Control.js';
import type ControlCommand from '../ControlCommand.js';

/**
 * A control of type "Dimmer", e.g. a dimmer block, or a dimmed light circuit or the master brightness of a
 * LightControllerV2. The states are undefined until an event is received, or if maintainLatestEvents is disabled
 */
class DimmerControl extends Control {
  static readonly controlType = 'Dimmer';

  /**
   * The current position of the dimmer, between min and max
   * @returns {number | undefined} the position
   */
  get position(): number | undefined {
    return this.latestValue('position');
  }

  /**
   * The current minimum position
   * @returns {number | undefined} the minimum
   */
  get min(): number | undefined {
    return this.latestValue('min');
  }

  /**
   * The current maximum position
   * @returns {number | undefined} the maximum
   */
  get max(): number | undefined {
    return this.latestValue('max');
  }

  /**
   * The current step of the position
   * @returns {number | undefined} the step
   */
  get step(): number | undefined {
    return this.latestValue('step');
  }

  /**
   * Creates the command setting the dimmer to its last known position, to be sent with LoxoneClient.control()
   * @returns {ControlCommand} the "on" command
   */
  on(): ControlCommand {
    return this.command('on');
  }

  /**
   * Creates the command disabling the dimmer, setting its position to 0, to be sent with LoxoneClient.control()
   * @returns {ControlCommand} the "off" command
   */
  off(): ControlCommand {
    return this.command('off');
  }

  /**
   * Creates the command setting the position, to be sent with LoxoneClient.control(). The Miniserver limits it to
   * min and max
   * @param {number} position the position
   * @returns {ControlCommand} the position command
   * @throws {RangeError} if the position is not a finite number
   */
  setPosition(position: number): ControlCommand {
    if (!Number.isFinite(position)) throw new RangeError(`Invalid dimmer position: ${position}`);
    return this.command(String(position));
  }
}

export default DimmerControl;
