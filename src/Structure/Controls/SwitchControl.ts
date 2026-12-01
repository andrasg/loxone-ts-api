import LoxoneValueEvent from '../../Events/LoxoneValueEvent.js';
import type TextMessage from '../../WebSocketMessages/TextMessage.js';
import Control from '../Control.js';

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
   * Activates the switch
   * @returns {Promise<TextMessage>} the response of the Miniserver
   */
  async on(): Promise<TextMessage> {
    return this.sendCommand('on');
  }

  /**
   * Deactivates the switch
   * @returns {Promise<TextMessage>} the response of the Miniserver
   */
  async off(): Promise<TextMessage> {
    return this.sendCommand('off');
  }
}

export default SwitchControl;
