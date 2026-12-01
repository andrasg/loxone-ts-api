import LoxoneValueEvent from '../../Events/LoxoneValueEvent.js';
import Control from '../Control.js';
import type ControlCommand from '../ControlCommand.js';

/**
 * A control of type "Switch", e.g. a virtual input switch, a push button block or a switched light circuit of a
 * LightControllerV2
 */
class SwitchControl extends Control {
  static readonly controlType = 'Switch';

  /**
   * Whether the switch is on, from the latest event of its "active" state
   * @returns {boolean | undefined} undefined until an event is received, or if maintainLatestEvents is disabled
   */
  get active(): boolean | undefined {
    const event = this.statesByName.get('active')?.latestEvent;
    return event instanceof LoxoneValueEvent ? event.value !== 0 : undefined;
  }

  /**
   * Creates the command activating the switch, to be sent with LoxoneClient.control()
   * @returns {ControlCommand} the "on" command
   */
  on(): ControlCommand {
    return this.command('on');
  }

  /**
   * Creates the command deactivating the switch, to be sent with LoxoneClient.control()
   * @returns {ControlCommand} the "off" command
   */
  off(): ControlCommand {
    return this.command('off');
  }
}

export default SwitchControl;
