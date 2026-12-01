class OpenGD77Serial
 {
  constructor() {
    this.device = null;
    this.connected = false;
    
    // Track all claimed interfaces for proper cleanup
    this.claimedInterfaces = [];
    
    // Radio type - MK22 or STM32 or C7000
    this.radioType = CONFIG.RADIO_TYPES.STM32;// Default to STM32 as its now the most common
    this.radioModel = '';
    
  
    this.isHIDMode = false;


    
    // Communication buffer
    this.commsBuffer = new Uint8Array(128 * 1024);
    
    // Progress callback
    this.onProgress = null;
    this.onStatusChange = null;
    
    this.CDC_BAUD_RATE = 9600;
    this.CDC_DATA_BITS = 8;
    this.CDC_STOP_BITS = 0;   // 0 = 1 stop bit (USB CDC encoding)
    this.CDC_PARITY = 0;      // 0 = None
    
    
    // Current data sector for STM32 flash writes
    this.dataSector = -1;
    
    this.usbBufferSize = 1024;
    
    // Debug logging enabled for STM32 troubleshooting
    this.debugEnabled = true;

    // STM32 radio firmware output types
    this.OUTPUT_TYPE = {
      MD9600: 'MD9600',
      MDUV380: 'MDUV380',
      MD2017: 'MD2017',
      DM1701: 'DM1701'
    };

    // Listen for USB disconnect events to detect when radio reboots or is unplugged
    if (typeof navigator !== 'undefined' && navigator.usb) {
      navigator.usb.addEventListener('disconnect', (event) => {
        this.handleUSBDisconnect(event);
      });
    }

    // Listen for WebHID disconnect events (MK22 HID bootloader on Windows)
    if (typeof navigator !== 'undefined' && navigator.hid) {
      navigator.hid.addEventListener('disconnect', (event) => {
        this.handleHIDDisconnect(event);
      });
    }
  }

  /**
   * Handle USB disconnect event (e.g., radio reboot after firmware write)
   * @param {USBConnectionEvent} event - The disconnect event
   */
  handleUSBDisconnect(event) {
    // Check if the disconnected device is our connected device
    if (this.device && event.device === this.device) {
      console.log('USB device disconnected unexpectedly (radio may have rebooted)');
      
      // Reset connection state without trying to close the device (it's already gone)
      this.device = null;
      this.connected = false;
      this.updateStatus('disconnected', 'Radio disconnected - please reconnect');
    }
  }

  /**
   * Debug logging helper - formats bytes as hex string for readable output
   * @param {string} prefix - Log message prefix
   * @param {Uint8Array|Array} data - Byte array to log
   * @param {number} maxBytes - Maximum bytes to display (default 32)
   */
  debugLog(prefix, data, maxBytes = 32) {
    if (!this.debugEnabled) return;
    
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const displayBytes = bytes.slice(0, Math.min(bytes.length, maxBytes));
    const hexStr = Array.from(displayBytes).map(b => b.toString(16).padStart(2, '0')).join(' ');
    const asciiStr = Array.from(displayBytes).map(b => (b >= 32 && b < 127) ? String.fromCharCode(b) : '.').join('');
    const truncated = bytes.length > maxBytes ? ` ... (${bytes.length} bytes total)` : '';
    
    console.log(`[DEBUG] ${prefix}`);
    console.log(`  HEX: ${hexStr}${truncated}`);
    console.log(`  ASCII: ${asciiStr}${truncated}`);
  }

  /**
   * Simple debug message logging
   * @param {string} message - Message to log
   */
  debugMessage(message) {
    if (!this.debugEnabled) return;
    console.log(`[DEBUG] ${message}`);
  }

  /**
   * Send command following the C# protocol
   * Matches sendCommand() in OpenGD77Form.cs (lines 153-188)
   * 
   * C# protocol:
   * - Allocates 64-byte buffer, always writes 32 bytes: commPort.Write(buffer, 0, 32)
   * - buffer[0] = 'C' (0x43), buffer[1] = commandNumber
   * - Command 2 (text): buffer[3]=y, buffer[4]=size, buffer[5]=alignment,
   *   buffer[6]=inverted, buffer[7..]=message (up to 16 chars)
   * - Command 6 (special): buffer[2] = optionNumber
   * - Polls BytesToRead for up to 100 retries with 1ms sleep
   * - Reads response: commPort.Read(buffer, 0, 64)
   * - Validates buffer[1] == commandNumber
   * 
   * Command Numbers:
   *   0 - Enter CPS mode (show CPS screen)
   *   1 - Clear display buffer
   *   2 - Write text to display
   *   3 - Render display buffer to screen
   *   4 - Turn on backlight
   *   5 - Close CPS session (exit CPS mode)
   *   6 - Special functions (option in x_or_option):
   *       0: Save settings (NOT VFOs), trigger reboot
   *       1: Reboot only
   *       2: Save settings and VFOs to codeplug
   *       3: Flash green LED
   *       4: Flash red LED
   *       5: Initialize codec internal buffers (for audio upload)
   *       6: Initialize sound buffers (soundInit)
   *       7: Set date/time (4-byte timestamp at buffer[3..6])
   *       8: Stop GPS NMEA output
   *       9: Resume GPS NMEA output
   *      10: Wait 10ms
   *   7 - Restore GPS NMEA mode
   *   254 - Ping (keep-alive)
   * 
   * @param {number} commandNumber - Command number (0=CPS mode, 1=clear, 2=text, 3=render, 5=close, 6=special)
   * @param {number} x_or_option - X position for cmd 2, option number for cmd 6 (default 0)
   * @param {number} y - Y position for command 2 (default 0)
   * @param {number} iSize - Font size for command 2 (1=small, 2=medium, 3=large)
   * @param {number} alignment - Text alignment for command 2 (0=left, 1=center, 2=right)
   * @param {number} isInverted - Inverted text for command 2 (0=normal, 1=inverted)
   * @param {string} message - Text message for command 2 (max 16 chars)
   * @returns {Promise<boolean>} - True if command was acknowledged
   */
  async sendCommand(commandNumber, x_or_option = 0, y = 0, iSize = 0, alignment = 0, isInverted = 0, message = '') {
    // C# sends variable-length commands, NOT always 32 bytes
    // Reference: OpenGD77Form.cs sendCommand() function
    // C# uses: byte[] array = new byte[1032]; int num2 = 2; then port.Write(array, 0, num2);
    const buffer = new Uint8Array(1032);
    let sendLength = 2; // Base length: command header + command number (matches C# num2)
    buffer[0] = 0x43; // 'C'
    buffer[1] = commandNumber;
    
    switch (commandNumber) {
      case 2:
        // Text display: buffer[3]=y, buffer[4]=size, buffer[5]=alignment,
        // buffer[6]=inverted, buffer[7..]=message (max 16 chars)
        // C#: num2 += 5 + Math.Min(message.Length, 16);
        buffer[3] = y;
        buffer[4] = iSize;
        buffer[5] = alignment;
        buffer[6] = isInverted;
        const msgBytes = new TextEncoder().encode(message.substring(0, 16));
        buffer.set(msgBytes, 7);
        sendLength = 7 + msgBytes.length;
        break;
      case 6:
        // Special command: buffer[2] = option, num2++ (so 3 bytes total)
        // C#: array[2] = (byte)x_or_command_option_number; num2++;
        buffer[2] = x_or_option;
        sendLength = 3;
        break;
      default:
        // Other commands send just 2 bytes (command header + command number)
        sendLength = 2;
        break;
    }
    
    this.debugMessage(`Sending STM32 command ${commandNumber} (option: ${x_or_option}, ${sendLength} bytes)`);
    this.debugLog('STM32 command buffer', buffer.slice(0, sendLength));
    
    // C#: port.Write(array, 0, num2); - send variable length
    await this.sendData(buffer.slice(0, sendLength));
    
    // C#: while (commPort.BytesToRead == 0 && retries-- > 0) { Thread.Sleep(1); }
    // 100 retries with 1ms sleep = 100ms max wait
    const response = await this.receiveData(5000, 1);
    this.debugLog('STM32 command response', response);
    
    // The firmware response for 'C' commands (cpsHandleCommand) is a single '-' (0x2D) byte.
    // This is NOT an error - it's the expected success response for all CPS commands.
    // Reference: MK22 firmware usb_com.c line 803-806:
    //   usbComSendBuf[0] = '-';
    //   USB_DeviceCdcAcmSend(... usbComSendBuf, 1);
    // Reference: STM32 firmware usb_com.c line 898-902:
    //   usbComSendBuf[0] = '-';
    //   hasToReply = true;
    //   replyLength = 1;
    //
    // The C# CPS sendCommand() returns (buffer[1] == commandNumber), which would fail
    // for most commands since only 1 byte is received. However, the CPS ignores the
    // return value for command 6 (save/reboot) and just closes the port.
    // We should accept '-' as a success response for all 'C' commands.
    const success = response.length >= 1 && response[0] === 0x2D; // '-' = success
    this.debugMessage(`STM32 command ${commandNumber} ${success ? 'SUCCESS' : 'FAILED'} (response[0]=0x${response[0]?.toString(16) || 'N/A'}, expected=0x2D '-')`);
    
    return success;
  }

  isSupported()
  {
    return 'serial' in navigator;
  }

  getRadioType()
  {
    return this.radioType;
  }

  setRadioType(type) {
    if (type === CONFIG.RADIO_TYPES.MK22 || type === CONFIG.RADIO_TYPES.STM32 || type === CONFIG.RADIO_TYPES.C7000)
    {
      this.radioType = type;
      Utils.storage.set(CONFIG.STORAGE.RADIO_TYPE, type);
    }
  }

  /**
   * Set the radio's date/time (STM32 only)
   * Uses Command 6, option 7 with a 4-byte Unix timestamp
   * @param {Date} date - JavaScript Date object to set
   * @returns {Promise<boolean>} - True if successful
   */
  async setRadioDateTime(date = new Date()) {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }
    
    if (this.radioType !== CONFIG.RADIO_TYPES.STM32) {
      throw new Error('Date/time setting is only supported on STM32 radios');
    }
    
    // Send Command 6, option 7 with timestamp
    // Buffer format: [0x43, 0x06, 0x07, ts0, ts1, ts2, ts3]
    const timestamp = Math.floor(date.getTime() / 1000);
    const buffer = new Uint8Array(32);
    buffer[0] = 0x43; // 'C'
    buffer[1] = 6;    // Command 6
    buffer[2] = 7;    // Option 7: Set date/time
    buffer[3] = timestamp & 0xFF;
    buffer[4] = (timestamp >> 8) & 0xFF;
    buffer[5] = (timestamp >> 16) & 0xFF;
    buffer[6] = (timestamp >> 24) & 0xFF;
    
    this.debugMessage(`Setting radio date/time to: ${date.toISOString()}`);
    await this.sendData(buffer);
    const response = await this.receiveData(5000, 1);
    
    return response.length >= 2 && response[1] === 6;
  }

  /**
   * Flash LED on the radio (STM32 only)
   * @param {string} color - 'green' or 'red'
   * @returns {Promise<boolean>} - True if successful
   */
  async flashLED(color = 'green') {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }
    
    if (this.radioType !== CONFIG.RADIO_TYPES.STM32) {
      throw new Error('LED control is only supported on STM32 radios');
    }
    
    const option = color === 'red' ? 4 : 3;
    return await this.sendCommand(6, option);
  }

  /**
   * Save settings to radio (STM32 only)
   * @param {boolean} includeVFOs - Whether to also save VFO settings
   * @param {boolean} reboot - Whether to reboot after saving
   * @returns {Promise<boolean>} - True if successful
   */
  async saveSettings(includeVFOs = true, reboot = true) {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }
    
    if (this.radioType !== CONFIG.RADIO_TYPES.STM32) {
      throw new Error('Save settings is only supported on STM32 radios');
    }
    
    if (includeVFOs) {
      // Option 2: Save settings and VFOs to codeplug (no automatic reboot)
      return await this.sendCommand(6, 2);
    } else if (reboot) {
      // Option 0: Save settings (NOT VFOs) and trigger reboot
      return await this.sendCommand(6, 0);
    } else {
      // Option 2: Save settings and VFOs (default behavior when not rebooting)
      return await this.sendCommand(6, 2);
    }
  }

  /**
   * Reboot the radio (STM32 only)
   * @returns {Promise<boolean>} - True if successful
   */
  async rebootRadio() {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }
    
    if (this.radioType !== CONFIG.RADIO_TYPES.STM32) {
      throw new Error('Reboot is only supported on STM32 radios');
    }
    
    // Option 1: Reboot only (without saving)
    return await this.sendCommand(6, 1);
  }

  /**
   * Initialize audio buffers for custom sound upload (STM32 only)
   * Must be called before uploading WAV data
   * @returns {Promise<boolean>} - True if successful
   */
  async initAudioBuffers() {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }
    
    if (this.radioType !== CONFIG.RADIO_TYPES.STM32) {
      throw new Error('Audio buffer init is only supported on STM32 radios');
    }
    
    // Option 5: Initialize codec internal buffers
    const result1 = await this.sendCommand(6, 5);
    // Option 6: Initialize sound buffers
    const result2 = await this.sendCommand(6, 6);
    
    return result1 && result2;
  }


  /**
   * Request access to an OpenGD77 radio
   * Supports both MK22 (GD-77) and STM32 (TYT) radios
   */

  async connect()
  {
        this.device = await navigator.serial.requestPort();
  
        console.log(this.device);
        console.log("Port selected");
      
        await this.device.open({   baudRate: 115200,   bufferSize: 1024 * 1024     });
        console.log("Port opened at 9600 baud");
        this.connected = true;

        this.radioModel = this.device.productName || (this.radioType === CONFIG.RADIO_TYPES.STM32 ? 'TYT Radio' : 'OpenGD77');
        const modeStr =  'Serial';
        this.updateStatus('connected', `Connected: ${this.radioModel} (${this.radioType} ${modeStr})`);
      
      return true;
  }


 /**
   * Disconnect from the radio
   */
  async disconnect() {

    if (this.device) {
      try {
          await port.close();
        // Release all claimed interfaces
      } catch (e) {
        console.warn('Disconnect warning:', e);
      }
      this.device = null;
    }
    this.connected = false;
    this.updateStatus('disconnected', 'No Radio Connected');
  }

  /**
   * Update connection status
   */
  updateStatus(status, message) {
    if (this.onStatusChange) {
      this.onStatusChange(status, message);
    }
  }

  /**
   * Report progress
   */
  reportProgress(percent, message = '') {
    if (this.onProgress) {
      this.onProgress(percent, message);
    }
  }


  async sendData(data) {
    if (!this.connected || !this.device) 
    {
      throw new Error('Not connected to radio');
    }

    const writer = this.device.writable.getWriter();
    await writer.write(data);

    writer.releaseLock();
  }
  
async receiveData(timeout = 5000, expectedMinBytes = 2) 
{
    if (!this.connected || !this.device) {
      throw new Error('Not connected to radio');
    }
    const chunks = [];
    let totalLength = 0;
  
    const timeoutPromise = new Promise((_, reject) =>
    setTimeout(() => reject(
      new Error('Read timeout')
    ), timeout)
    );

    async function readLoop(thedevice) {
       const reader = thedevice.readable.getReader();


        while (totalLength < expectedMinBytes) {
          const { value, done } = await reader.read();
          if (done) {
            throw new Error('Stream closed before minimum bytes received');
          }

          chunks.push(value);
          totalLength += value.length;
        }

        // Combine chunks into one Uint8Array
        const result = new Uint8Array(totalLength);
        let offset = 0;
        for (const chunk of chunks) {
          result.set(chunk, offset);
          offset += chunk.length;
        }
        reader.releaseLock();
        return result;
      }

    return Promise.race([readLoop(this.device), timeoutPromise]);
}


  /**
   * Initialize communication protocol
   * For HID bootloader mode (MK22 only): Uses PROGRA bootloader command sequence
   * For CDC-ACM serial mode (both MK22 and STM32): Uses OpenGD77 serial protocol
   * 
   * Based on OpenGD77Form.cs worker_DoWork():
   * The CPS opens the serial port and directly sends sendCommand(0) to enter CPS mode.
   * If the radio is running OpenGD77 firmware, it responds with ACK and enters CPS screen.
   * No wake-up or special handshake is needed for the serial protocol.
   * 
   * Protocol selection is based on communication MODE (HID vs CDC-ACM), NOT radio type:
   * - CDC-ACM (0x1FC9:0x0094): Both MK22 and STM32 use the same OpenGD77 serial protocol
   * - HID (0x15A2:0x0073): MK22 bootloader uses PROGRA command sequence
   */
  async initProtocol() {
    // Use CDC-ACM serial protocol for non-HID mode (applies to BOTH MK22 and STM32)
    // The protocol is the same regardless of radioType when in CDC-ACM serial mode
    if (true) {
      this.debugMessage('=== CDC-ACM SERIAL INIT PROTOCOL START ===');
      this.debugMessage(`Radio type: ${this.radioType}`);
      this.debugMessage(`CDC-ACM baud rate: ${this.CDC_BAUD_RATE}`);
      this.debugMessage(`USB buffer size: ${this.usbBufferSize} bytes`);
      
      const maxRetries = 3;
      let lastError = null;
      
      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        this.debugMessage(`=== Init attempt ${attempt}/${maxRetries} ===`);
        
        try {
          // C# OpenGD77Form.cs: if (!sendCommand(0)) { error... }
          // Command 0 enters CPS mode - the radio shows the CPS screen
          // This is the FIRST and ONLY init command needed
          this.debugMessage('Sending CPS mode command 0...');
          const success = await this.sendCommand(0);
          
          if (success) {
            this.debugMessage('=== CDC-ACM SERIAL INIT PROTOCOL SUCCESS (radio in CPS mode) ===');
            return new Uint8Array(8);
          }
          
          lastError = new Error(`Serial initialization failed: Command 0 not acknowledged (attempt ${attempt}/${maxRetries})`);
          this.debugMessage(`Attempt ${attempt} failed: Command not acknowledged`);
          
        } catch (e) {
          lastError = e;
          this.debugMessage(`Attempt ${attempt} failed: ${e.message}`);
        }
        
        // Wait before retrying
        if (attempt < maxRetries) {
          this.debugMessage(`Waiting 500ms before retry...`);
          await new Promise(resolve => setTimeout(resolve, 500));
        }
      }
      
      this.debugMessage('=== CDC-ACM SERIAL INIT FAILED (all retries exhausted) ===');
      if (!lastError) {
        lastError = new Error('Serial initialization failed after all retry attempts. Ensure the radio is powered on and connected properly.');
      }
      throw lastError;
      
    } 
  }

  async readCodeplug(onProgress)
   {
    if (!this.connected) 
    {
      throw new Error('Not connected to radio');
    }
   
    this.debugMessage('=== READ CODEPLUG OPERATION START ===');
    this.debugMessage(`Radio type: ${this.radioType}`);
    
    
    try {
      // Initialize protocol
      this.debugMessage('Calling initProtocol...');
      await this.initProtocol();
      this.debugMessage('initProtocol completed successfully');
      
      if (this.radioType === CONFIG.RADIO_TYPES.MK22) {
        return await this.readCodeplugMK22Serial(onProgress);
      } 
      else
      {
        return await this.readCodeplugSTM32(onProgress);
      }
      
    } catch (error) {
      this.debugMessage(`=== READ CODEPLUG FAILED: ${error.message} ===`);
      this.reportProgress(0, 'Read failed');
      throw error;
    }
  }


  /**
   * Read codeplug from MK22 radio in CDC-ACM serial mode (GD-77, DM-1801, RD-5R)
   * Uses OpenGD77 serial protocol with EEPROM/Flash data modes
   * Based on READ_CODEPLUG case in OpenGD77Form.cs
   * 
   * Key differences from STM32:
   * - MK22 uses DataModeReadEEPROM (2) for segments 1 & 2 (real EEPROM)
   * - MK22 uses DataModeReadFlash (1) for segments 3 & 4 (SPI Flash)
   * - No STM32_FLASH_ADDRESS_OFFSET needed for MK22
   */
  async readCodeplugMK22Serial(onProgress) {
    this.debugMessage('=== MK22 SERIAL READ CODEPLUG START ===');
    
    const transferLength = CONFIG.PROTOCOL.CODEPLUG_END - CONFIG.PROTOCOL.CODEPLUG_START;
    const DATA_MODE_READ_FLASH = CONFIG.PROTOCOL.DATA_MODE.READ_FLASH;   // 1
    const DATA_MODE_READ_EEPROM = CONFIG.PROTOCOL.DATA_MODE.READ_EEPROM; // 2
    
    this.debugMessage(`Transfer length: ${transferLength} bytes`);
    
    // C# OpenGD77Form.cs READ_CODEPLUG case:
    // After sendCommand(0) succeeds (done in initProtocol), send display commands:

    await this.sendCommand(1);                               // Clear screen
    await this.sendCommand(2, 0, 0, 3, 1, 0, 'CPS'); // Line 1: "CPS"
    await this.sendCommand(2, 0, 16, 3, 1, 0, 'Reading');   // Line 2: "Reading"
    await this.sendCommand(2, 0, 32, 3, 1, 0, 'Codeplug');  // Line 3: "Codeplug"
    await this.sendCommand(3);                               // Render screen
    await this.sendCommand(6, 3);                            // Flash green LED
    await this.sendCommand(6, 2);                            // Save settings and VFOs
    
    // Small delay to ensure command responses are fully processed before bulk read
    await this.delay(50);
    
    
    // Codeplug segment addresses (from OpenGD77Form.cs READ_CODEPLUG for MK22)
    // MK22 uses real EEPROM and SPI Flash, not emulated flash
    const SEGMENT1_START = 0x80;          // 128 - buffer start position
    const SEGMENT1_END = 0x6000;          // 24576 - buffer end position
    const SEGMENT2_START = 0x7500;        // 29952 - buffer start position
    const SEGMENT2_END = 0xB000;          // 45056 - buffer end position
    const CODEPLUG_FLASH_PART_START = 0xB000;  // 45056 - buffer position for channels 129+, zones, contacts, TG lists
    const CODEPLUG_FLASH_PART_END = 0x1EE60;   // 126560 - end of codeplug data
    const CUSTOM_DATA_START = 0x1EE60;    // 126560 - custom data (boot image, melody, theme)
    const CUSTOM_DATA_END = 0x20000;      // 131072 - end of codeplug buffer
    const FLASH_BASE_ADDR = 0x7B000;      // 503808 - base address of codeplug data in SPI Flash
    
    this.debugMessage('Segment addresses (from OpenGD77Form.cs READ_CODEPLUG for MK22):');
    this.debugMessage(`  Segment 1: buffer 0x${SEGMENT1_START.toString(16)} - 0x${SEGMENT1_END.toString(16)} (${SEGMENT1_END - SEGMENT1_START} bytes) mode=EEPROM(2)`);
    this.debugMessage(`  Segment 2: buffer 0x${SEGMENT2_START.toString(16)} - 0x${SEGMENT2_END.toString(16)} (${SEGMENT2_END - SEGMENT2_START} bytes) mode=EEPROM(2)`);
    this.debugMessage(`  Segment 3: buffer 0x${CODEPLUG_FLASH_PART_START.toString(16)} - 0x${CODEPLUG_FLASH_PART_END.toString(16)} from radio 0x${FLASH_BASE_ADDR.toString(16)} mode=Flash(1)`);
    this.debugMessage(`  Segment 4: buffer 0x${CUSTOM_DATA_START.toString(16)} - 0x${CUSTOM_DATA_END.toString(16)} from radio 0x0 mode=Flash(1)`);
    
    this.commsBuffer.fill(0);
    
    // Segment 1: EEPROM (0x80 - 0x6000)
    // C# for MK22: dataObj.mode = DataModeReadEEPROM; startDataAddressInTheRadio = 0x0080
    // Contains channels 1-128, general settings, DTMF, APRS, scan lists, etc.
    this.debugMessage('=== Reading Segment 1 (MK22 EEPROM) ===');
    this.reportProgress(5, 'Reading segment 1...');
    const segment1Data = await this.readFlashOrEEPROM(SEGMENT1_START, SEGMENT1_END - SEGMENT1_START, DATA_MODE_READ_EEPROM, (p) => {
      this.reportProgress(5 + (p * 0.20), `Reading: ${Math.round(5 + (p * 0.20))}%`);
    });
    this.commsBuffer.set(segment1Data, SEGMENT1_START);
    this.debugMessage(`Segment 1 complete: Got ${segment1Data.length} bytes`);
    
    // Segment 2: EEPROM (0x7500 - 0xB000)
    // C# for MK22: dataObj.mode = DataModeReadEEPROM; startDataAddressInTheRadio = 0x7500
    // Contains boot settings, VFO A, VFO B
    this.debugMessage('=== Reading Segment 2 (MK22 EEPROM) ===');
    this.reportProgress(25, 'Reading segment 2...');
    const segment2Data = await this.readFlashOrEEPROM(SEGMENT2_START, SEGMENT2_END - SEGMENT2_START, DATA_MODE_READ_EEPROM, (p) => {
      this.reportProgress(25 + (p * 0.15), `Reading: ${Math.round(25 + (p * 0.15))}%`);
    });
    this.commsBuffer.set(segment2Data, SEGMENT2_START);
    this.debugMessage(`Segment 2 complete: Got ${segment2Data.length} bytes`);
    
    // Segment 3: SPI Flash codeplug area (channels 129+, zones, contacts, TG lists)
    // C# for MK22: dataObj.mode = DataModeReadFlash; startDataAddressInTheRadio = 0x7B000
    // This segment contains extended channels (banks 1-7), zone data, contacts, RX group lists (TG lists)
    this.debugMessage('=== Reading Segment 3 (MK22 SPI Flash - extended channels, zones, contacts, TG lists) ===');
    const segment3Length = CODEPLUG_FLASH_PART_END - CODEPLUG_FLASH_PART_START;
    this.debugMessage(`Segment 3: Reading ${segment3Length} bytes from radio address 0x${FLASH_BASE_ADDR.toString(16)} using Flash mode`);
    this.reportProgress(40, 'Reading Flash segment 3...');
    const segment3Data = await this.readFlashOrEEPROM(FLASH_BASE_ADDR, segment3Length, DATA_MODE_READ_FLASH, (p) => {
      this.reportProgress(40 + (p * 0.35), `Reading Flash: ${Math.round(40 + (p * 0.35))}%`);
    });
    this.commsBuffer.set(segment3Data, CODEPLUG_FLASH_PART_START);
    this.debugMessage(`Segment 3 complete: Got ${segment3Data.length} bytes`);
    
    // Segment 4: OpenGD77 custom data in SPI Flash (boot image, melody, theme)
    // C# for MK22: dataObj.mode = DataModeReadFlash; startDataAddressInTheRadio = 0x0
    this.debugMessage('=== Reading Segment 4 (MK22 Custom Data in SPI Flash) ===');
    const segment4Length = CUSTOM_DATA_END - CUSTOM_DATA_START;
    this.debugMessage(`Segment 4: Reading ${segment4Length} bytes from radio address 0x0 using Flash mode`);
    this.reportProgress(75, 'Reading Flash segment 4 (custom data)...');
    const segment4Data = await this.readFlashOrEEPROM(0, segment4Length, DATA_MODE_READ_FLASH, (p) => {
      this.reportProgress(75 + (p * 0.20), `Reading Flash: ${Math.round(75 + (p * 0.20))}%`);
    });
    this.commsBuffer.set(segment4Data, CUSTOM_DATA_START);
    this.debugMessage(`Segment 4 complete: Got ${segment4Data.length} bytes`);
    
    // C# OpenGD77Form.cs: sendCommand(5) - close CPS screen on radio
    this.debugMessage('Sending close CPS screen command...');
    await this.sendCommand(5);
    
    this.debugMessage('=== MK22 SERIAL READ CODEPLUG COMPLETE ===');
    this.debugMessage(`Total bytes read: ${transferLength}`);
    this.reportProgress(100, 'Read complete');
    
    return this.commsBuffer.slice(0, transferLength);
  }


  async readCodeplugSTM32(onProgress) 
  {
    this.debugMessage('===  READ CODEPLUG START ===');
    
    const transferLength = CONFIG.PROTOCOL.CODEPLUG_END - CONFIG.PROTOCOL.CODEPLUG_START;
    const DATA_MODE_READ_FLASH = CONFIG.PROTOCOL.DATA_MODE.READ_FLASH;   // 1
    const DATA_MODE_READ_EEPROM = CONFIG.PROTOCOL.DATA_MODE.READ_EEPROM; // 2
    
    // STM32 flash address offset - the EEPROM is emulated in flash starting at this offset
    // C#: STM32_FLASH_ADDRESS_OFFSET = FLASH_MEMORY_EEPROM_EMU_SIZE = 131072 (0x20000)
    const STM32_FLASH_OFFSET = CONFIG.PROTOCOL.STM32_FLASH_OFFSET;  // 0x20000
    
    this.debugMessage(`Transfer length: ${transferLength} bytes`);
    this.debugMessage(`STM32 Flash address offset: 0x${STM32_FLASH_OFFSET.toString(16)}`);
    
    await this.sendCommand(1);                               // Clear screen
    await this.sendCommand(2, 0, 0, 3, 1, 0, 'CPS'); // Line 1: "CPS"
    await this.sendCommand(2, 0, 16, 3, 1, 0, 'Reading');   // Line 2: "Reading"
    await this.sendCommand(2, 0, 32, 3, 1, 0, 'Codeplug');  // Line 3: "Codeplug"
    await this.sendCommand(3);                               // Render screen
    await this.sendCommand(6, 3);                            // Flash green LED
    await this.sendCommand(6, 2);                            // Save settings and VFOs
    
    // Small delay to ensure command responses are fully processed before bulk read
    await this.delay(50);
    
    this.debugMessage('CPS display/setup commands complete');
    
    // Codeplug segment addresses (from OpenGD77Form.cs READ_CODEPLUG)
    // Buffer positions are where data is stored in the local codeplug buffer
    // Radio addresses are where data is read from on the radio's flash/EEPROM
    const SEGMENT1_START = 0x80;          // 128 - buffer start position
    const SEGMENT1_END = 0x6000;          // 24576 - buffer end position
    const LUCZ_START = 0x6000;            // 24576 - Last Used Channels in Zone data start
    const LUCZ_END = 0x6050;              // 24656 - approximately, depends on LAST_USED_CHANNEL_IN_ZONE_BLOCK_SIZE
    const SEGMENT2_START = 0x7500;        // 29952 - buffer start position
    const SEGMENT2_END = 0xB000;          // 45056 - buffer end position
    const CODEPLUG_FLASH_PART_START = 0xB000;  // 45056 - buffer position for channels 129+, zones, contacts, TG lists
    const CODEPLUG_FLASH_PART_END = 0x1EE60;   // 126560 - end of codeplug data
    const CUSTOM_DATA_START = 0x1EE60;    // 126560 - custom data (boot image, melody, theme)
    const CUSTOM_DATA_END = 0x20000;      // 131072 - end of codeplug buffer
    const FLASH_BASE_ADDR = 0x7B000;      // 503808 - base address of codeplug data in flash (MK22)
    
    // For STM32 radios:
    // - Segments 1 & 2 use FLASH mode (1) instead of EEPROM mode (2)
    // - Segment 3 reads from (FLASH_BASE_ADDR + STM32_FLASH_OFFSET) = 0x9B000
    // - Segment 4 reads from (STM32_FLASH_OFFSET) = 0x20000
    this.debugMessage('Segment addresses (from OpenGD77Form.cs READ_CODEPLUG for STM32):');
    this.debugMessage(`  Segment 1: buffer 0x${SEGMENT1_START.toString(16)} - 0x${SEGMENT1_END.toString(16)} (${SEGMENT1_END - SEGMENT1_START} bytes) mode=Flash(1)`);
    this.debugMessage(`  LUCZ: buffer 0x${LUCZ_START.toString(16)} - 0x${LUCZ_END.toString(16)} mode=EEPROM(2)`);
    this.debugMessage(`  Segment 2: buffer 0x${SEGMENT2_START.toString(16)} - 0x${SEGMENT2_END.toString(16)} (${SEGMENT2_END - SEGMENT2_START} bytes) mode=Flash(1)`);
    this.debugMessage(`  Segment 3: buffer 0x${CODEPLUG_FLASH_PART_START.toString(16)} - 0x${CODEPLUG_FLASH_PART_END.toString(16)} from radio 0x${(FLASH_BASE_ADDR + STM32_FLASH_OFFSET).toString(16)} mode=Flash(1)`);
    this.debugMessage(`  Segment 4: buffer 0x${CUSTOM_DATA_START.toString(16)} - 0x${CUSTOM_DATA_END.toString(16)} from radio 0x${STM32_FLASH_OFFSET.toString(16)} mode=Flash(1)`);
    
    this.commsBuffer.fill(0);
    
    // Segment 1: Flash emulated EEPROM (0x80 - 0x6000)
    // C# for STM32: dataObj.mode = DataModeReadFlash; startDataAddressInTheRadio = 0x0080
    // Contains channels 1-128, general settings, DTMF, APRS, scan lists, etc.
    this.debugMessage('=== Reading Segment 1 (STM32 Flash emulated EEPROM) ===');
    this.reportProgress(5, 'Reading segment 1...');
    const segment1Data = await this.readFlashOrEEPROM(SEGMENT1_START, SEGMENT1_END - SEGMENT1_START, DATA_MODE_READ_FLASH, (p) => {
      this.reportProgress(5 + (p * 0.15), `Reading: ${Math.round(5 + (p * 0.15))}%`);
    });
    this.commsBuffer.set(segment1Data, SEGMENT1_START);
    this.debugMessage(`Segment 1 complete: Got ${segment1Data.length} bytes`);
    
    // LUCZ Segment: Last Used Channels in Zone data (EEPROM mode for both platforms)
    // C#: dataObj.mode = DataModeReadEEPROM; startDataAddressInTheRadio = ADDR_OPENGD77_LAST_USED_CHANNELS_DATA_START (0x6000)
    // This small segment uses EEPROM mode even on STM32
    this.debugMessage('=== Reading LUCZ Segment (EEPROM) ===');
    this.reportProgress(20, 'Reading LUCZ data...');
    const luczLength = LUCZ_END - LUCZ_START;
    const luczData = await this.readFlashOrEEPROM(LUCZ_START, luczLength, DATA_MODE_READ_EEPROM, (p) => {
      this.reportProgress(20 + (p * 0.05), `Reading: ${Math.round(20 + (p * 0.05))}%`);
    });
    this.commsBuffer.set(luczData, LUCZ_START);
    this.debugMessage(`LUCZ Segment complete: Got ${luczData.length} bytes`);
    
    // Segment 2: Flash emulated EEPROM (0x7500 - 0xB000)
    // C# for STM32: dataObj.mode = DataModeReadFlash; startDataAddressInTheRadio = 0x7500
    // Contains boot settings, VFO A, VFO B
    this.debugMessage('=== Reading Segment 2 (STM32 Flash emulated EEPROM) ===');
    this.reportProgress(25, 'Reading segment 2...');
    const segment2Data = await this.readFlashOrEEPROM(SEGMENT2_START, SEGMENT2_END - SEGMENT2_START, DATA_MODE_READ_FLASH, (p) => {
      this.reportProgress(25 + (p * 0.15), `Reading: ${Math.round(25 + (p * 0.15))}%`);
    });
    this.commsBuffer.set(segment2Data, SEGMENT2_START);
    this.debugMessage(`Segment 2 complete: Got ${segment2Data.length} bytes`);
    
    // Segment 3: Flash codeplug area (channels 129+, zones, contacts, TG lists)
    // C# for STM32: dataObj.mode = DataModeReadFlash; 
    //               startDataAddressInTheRadio = 503808 + STM32_FLASH_ADDRESS_OFFSET = 0x7B000 + 0x20000 = 0x9B000
    // This segment contains extended channels (banks 1-7), zone data, contacts, RX group lists (TG lists)
    this.debugMessage('=== Reading Segment 3 (Flash - extended channels, zones, contacts, TG lists) ===');
    const segment3Length = CODEPLUG_FLASH_PART_END - CODEPLUG_FLASH_PART_START;
    const segment3RadioAddr = FLASH_BASE_ADDR + STM32_FLASH_OFFSET;  // 0x7B000 + 0x20000 = 0x9B000
    this.debugMessage(`Segment 3: Reading ${segment3Length} bytes from radio address 0x${segment3RadioAddr.toString(16)} using Flash mode`);
    this.reportProgress(40, 'Reading Flash segment 3...');
    const segment3Data = await this.readFlashOrEEPROM(segment3RadioAddr, segment3Length, DATA_MODE_READ_FLASH, (p) => {
      this.reportProgress(40 + (p * 0.30), `Reading Flash: ${Math.round(40 + (p * 0.30))}%`);
    });
    this.commsBuffer.set(segment3Data, CODEPLUG_FLASH_PART_START);
    this.debugMessage(`Segment 3 complete: Got ${segment3Data.length} bytes`);
    
    // Segment 4: OpenGD77 custom data in Flash (boot image, melody, theme)
    // C# for STM32: dataObj.mode = DataModeReadFlash; 
    //               startDataAddressInTheRadio = STM32_FLASH_ADDRESS_OFFSET = 0x20000
    this.debugMessage('=== Reading Segment 4 (Custom Data) ===');
    const segment4Length = CUSTOM_DATA_END - CUSTOM_DATA_START;
    const segment4RadioAddr = STM32_FLASH_OFFSET;  // 0x20000
    this.debugMessage(`Segment 4: Reading ${segment4Length} bytes from radio address 0x${segment4RadioAddr.toString(16)} using Flash mode`);
    this.reportProgress(70, 'Reading Flash segment 4 (custom data)...');
    const segment4Data = await this.readFlashOrEEPROM(segment4RadioAddr, segment4Length, DATA_MODE_READ_FLASH, (p) => {
      this.reportProgress(70 + (p * 0.25), `Reading Flash: ${Math.round(70 + (p * 0.25))}%`);
    });
    this.commsBuffer.set(segment4Data, CUSTOM_DATA_START);
    this.debugMessage(`Segment 4 complete: Got ${segment4Data.length} bytes`);
    
    // Extended channel mode: read DMRID/VP flash area for extra channel data
    if (typeof EXTENDED_CHANNEL_MODE !== 'undefined' && EXTENDED_CHANNEL_MODE) {
      this.debugMessage('=== Reading Extended Channel Data (Scanner Mode) ===');
      const EXT_FLASH_START = SCANNER_LIMITS.EXT_CHANNEL_FLASH_START + STM32_FLASH_OFFSET; // 0x30000 + 0x20000 = 0x50000
      const EXT_FLASH_SIZE = (SCANNER_LIMITS.MAX_CHANNELS - CONFIG.LIMITS.MAX_CHANNELS) * SCANNER_LIMITS.CHANNEL_DATA_SIZE;
      this.reportProgress(85, 'Reading extended channels...');
      const extData = await this.readFlashOrEEPROM(EXT_FLASH_START, EXT_FLASH_SIZE, DATA_MODE_READ_FLASH, (p) => {
        this.reportProgress(85 + (p * 0.10), `Reading extended channels: ${Math.round(85 + (p * 0.10))}%`);
      });
      // Store extended channel data in a separate property for the codeplug parser
      this.extendedChannelData = extData;
      this.debugMessage(`Extended channel data complete: Got ${extData.length} bytes`);
    }

    // C# OpenGD77Form.cs: sendCommand(5) - close CPS screen on radio
    // C# OpenGD77Form.cs: sendCommand(7) - restore GPS NMEA mode if previously stopped
    this.debugMessage('Sending close CPS screen commands...');
    await this.sendCommand(5);
    await this.sendCommand(7);
    
    this.debugMessage('===  READ CODEPLUG COMPLETE ===');
    this.debugMessage(`Total bytes read: ${transferLength}`);
    this.reportProgress(100, 'Read complete');
    
    return this.commsBuffer.slice(0, transferLength);
  }

  /**
   * Send close CPS screen command to radio (used after STM32 operations)
   * C# OpenGD77Form.cs: sendCommand(5) - close CPS screen on radio
   */
  async sendCloseCommands() {
    this.debugMessage('===  SEND CLOSE COMMANDS ===');
    await this.sendCommand(5); // Close CPS screen
    this.debugMessage('===  CLOSE COMMANDS COMPLETE ===');
  }

  /**
   * Write codeplug to radio
   * Automatically uses the correct protocol based on radio type and connection mode:
   * - MK22 HID mode: Uses page-based addressing with CWB command (bootloader protocol)
   * - MK22 CDC-ACM serial mode: Uses OpenGD77 serial protocol with EEPROM/Flash modes
   * - STM32: Uses OpenGD77 serial protocol with writeFlash/writeEEPROM
   */
  async writeCodeplug(data, onProgress) {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }

    this.reportProgress(0, 'Initializing...');
    
    try {
      // Initialize protocol
      await this.initProtocol();
      
    if (this.radioType === CONFIG.RADIO_TYPES.MK22) {
        // MK22 CDC-ACM serial mode uses serial protocol with EEPROM/Flash modes
        await this.writeCodeplugMK22Serial(data, onProgress);
      } else {
        // STM32 radios use OpenGD77 serial protocol
        await this.writeCodeplugSTM32(data, onProgress);
      }
      
    } catch (error) {
      this.reportProgress(0, 'Write failed');
      throw error;
    }
  }


  /**
   * Write codeplug to MK22 radio in CDC-ACM serial mode (GD-77, DM-1801, RD-5R)
   * Uses OpenGD77 serial protocol with EEPROM/Flash writes
   * Based on WRITE_CODEPLUG case in OpenGD77Form.cs
   * 
   * Key differences from STM32:
   * - MK22 uses DataModeWriteEEPROM (4) for segments 1 & 2 (real EEPROM)
   * - MK22 uses DataModeWriteFlash (3) for segments 3 & 4 (SPI Flash)
   * - No STM32_FLASH_ADDRESS_OFFSET needed for MK22
   */
  async writeCodeplugMK22Serial(data, onProgress) {
    this.debugMessage('=== MK22 SERIAL WRITE CODEPLUG START ===');
    
    // Helper function to report progress to both callbacks (internal and external)
    const updateProgress = (percent, message) => {
      this.reportProgress(percent, message);
      if (onProgress) {
        onProgress(percent);
      }
    };
    
    // Segment address constants (from OpenGD77Form.cs WRITE_CODEPLUG for MK22)
    const SEGMENT1_START = 0x80;
    const SEGMENT1_END = 0x6000;
    const SEGMENT2_START = 0x7500;
    const SEGMENT2_END = 0xB000;
    const CODEPLUG_FLASH_PART_START = 0xB000;  // Start of flash codeplug section
    const CODEPLUG_FLASH_PART_END = 0x1EE60;   // End of flash codeplug section
    const CUSTOM_DATA_START = 0x1EE60;         // Custom data (boot image, melodies, etc.)
    const CUSTOM_DATA_END = 0x20000;
    const FLASH_BASE_ADDR = 0x7B000;           // Base address for extended codeplug in SPI Flash
    
    this.debugMessage('Segment addresses for MK22 (matching read addresses):');
    this.debugMessage(`  Segment 1: buffer 0x${SEGMENT1_START.toString(16)} - 0x${SEGMENT1_END.toString(16)} (${SEGMENT1_END - SEGMENT1_START} bytes) EEPROM, radio addr = buffer addr`);
    this.debugMessage(`  Segment 2: buffer 0x${SEGMENT2_START.toString(16)} - 0x${SEGMENT2_END.toString(16)} (${SEGMENT2_END - SEGMENT2_START} bytes) EEPROM, radio addr = buffer addr`);
    this.debugMessage(`  Segment 3: buffer 0x${CODEPLUG_FLASH_PART_START.toString(16)} - 0x${CODEPLUG_FLASH_PART_END.toString(16)} to radio 0x${FLASH_BASE_ADDR.toString(16)} Flash`);
    this.debugMessage(`  Segment 4: buffer 0x${CUSTOM_DATA_START.toString(16)} - 0x${CUSTOM_DATA_END.toString(16)} to radio 0x0 Flash`);
    
    // C# display commands for writing codeplug
    this.debugMessage('Sending CPS display commands...');
    await this.sendCommand(1);                                // Clear screen
    await this.sendCommand(2, 0, 0, 3, 1, 0, 'CPS');  // Line 1: "CPS"
    await this.sendCommand(2, 0, 16, 3, 1, 0, 'Writing');    // Line 2: "Writing"
    await this.sendCommand(2, 0, 32, 3, 1, 0, 'Codeplug');   // Line 3: "Codeplug"
    await this.sendCommand(3);                                // Render screen
    await this.sendCommand(6, 4);                             // Flash red LED
    await this.sendCommand(6, 2);                             // Save settings and VFOs
    
    this.commsBuffer.set(data);
    
    // Segment 1: EEPROM (0x80 - 0x6000) - radio address = buffer address
    this.debugMessage('=== Writing Segment 1 (MK22 EEPROM) ===');
    updateProgress(5, 'Writing codeplug... 5%');
    await this.writeEEPROM(SEGMENT1_START, this.commsBuffer.slice(SEGMENT1_START, SEGMENT1_END), (p) => {
      // Segment 1: 5% to 25% (20% range)
      const overallProgress = 5 + ((p / 100) * 20);
      updateProgress(overallProgress, `Writing codeplug... ${Math.round(overallProgress)}%`);
    });
    this.debugMessage('Segment 1 complete');
    
    // Segment 2: EEPROM (0x7500 - 0xB000) - radio address = buffer address
    this.debugMessage('=== Writing Segment 2 (MK22 EEPROM) ===');
    updateProgress(25, 'Writing codeplug... 25%');
    await this.writeEEPROM(SEGMENT2_START, this.commsBuffer.slice(SEGMENT2_START, SEGMENT2_END), (p) => {
      // Segment 2: 25% to 40% (15% range)
      const overallProgress = 25 + ((p / 100) * 15);
      updateProgress(overallProgress, `Writing codeplug... ${Math.round(overallProgress)}%`);
    });
    this.debugMessage('Segment 2 complete');
    
    // Segment 3: SPI Flash (0xB000 - 0x1EE60) - radio address = 0x7B000
    this.debugMessage('=== Writing Segment 3 (MK22 SPI Flash) ===');
    updateProgress(40, 'Writing codeplug... 40%');
    await this.writeFlash(FLASH_BASE_ADDR, this.commsBuffer.slice(CODEPLUG_FLASH_PART_START, CODEPLUG_FLASH_PART_END), (p) => {
      // Segment 3: 40% to 70% (30% range)
      const overallProgress = 40 + ((p / 100) * 30);
      updateProgress(overallProgress, `Writing codeplug... ${Math.round(overallProgress)}%`);
    });
    this.debugMessage('Segment 3 complete');
    
    // Segment 4: SPI Flash custom data (0x1EE60 - 0x20000) - radio address = 0x0
    this.debugMessage('=== Writing Segment 4 (MK22 SPI Flash custom data) ===');
    updateProgress(70, 'Writing codeplug... 70%');
    await this.writeFlash(0, this.commsBuffer.slice(CUSTOM_DATA_START, CUSTOM_DATA_END), (p) => {
      // Segment 4: 70% to 95% (25% range)
      const overallProgress = 70 + ((p / 100) * 25);
      updateProgress(overallProgress, `Writing codeplug... ${Math.round(overallProgress)}%`);
    });
    this.debugMessage('Segment 4 complete');
    
    // C# OpenGD77Form.cs: sendCommand(6, 0) - save settings and reboot
    this.debugMessage('Sending save settings and reboot command...');
    await this.sendCommand(6, 0);
    
    this.debugMessage('=== MK22 SERIAL WRITE CODEPLUG COMPLETE ===');
    updateProgress(100, 'Write complete');
  }

  /**
   * Write codeplug to STM32 radio (TYT MD-UV380, MD-9600, etc.)
   * Uses OpenGD77 serial protocol with flash/EEPROM writes
   * Based on WRITE_CODEPLUG case in OpenGD77Form.cs
   * 
   * C# OpenGD77Form.cs WRITE_CODEPLUG uses:
   * - WriteEEPROM for segments 1 & 2 (EEPROM areas)
   * - WriteFlash for segments 3 & 4 (Flash areas)
   * - sendCommand(6, 0) at end to save settings (NOT VFOs) and reboot
   */
  async writeCodeplugSTM32(data, onProgress) {
    this.debugMessage('===  WRITE CODEPLUG START ===');
    
    // Helper function to report progress to both callbacks (internal and external)
    const updateProgress = (percent, message) => {
      this.reportProgress(percent, message);
      if (onProgress) {
        onProgress(percent);
      }
    };
    
    // STM32 flash address offset - the codeplug flash area starts at this offset in SPI flash
    // This matches the FLASH_ADDRESS_OFFSET in the STM32 firmware (codeplug.h line 170)
    // On STM32: #define FLASH_ADDRESS_OFFSET (128 * 1024) = 0x20000
    const STM32_FLASH_OFFSET = CONFIG.PROTOCOL.STM32_FLASH_OFFSET;  // 0x20000
    
    // Segment address constants
    const SEGMENT1_START = 0x80;
    const SEGMENT1_END = 0x6000;
    const SEGMENT2_START = 0x7500;
    const SEGMENT2_END = 0xB000;
    const CODEPLUG_FLASH_PART_START = 0xB000;  // Start of flash codeplug section
    const CODEPLUG_FLASH_PART_END = 0x1EE60;   // End of flash codeplug section
    const CUSTOM_DATA_START = 0x1EE60;         // Custom data (boot image, melodies, etc.)
    const CUSTOM_DATA_END = 0x20000;
    const FLASH_BASE_ADDR = 0x7B000;           // Base address for extended codeplug in flash
    
    // STM32 radio addresses for flash segments (must match read addresses):
    // - Segments 1 & 2: Use writeFlash at buffer address (flash-emulated EEPROM area)
    // - Segment 3: Write to FLASH_BASE_ADDR + STM32_FLASH_OFFSET = 0x9B000
    // - Segment 4: Write to STM32_FLASH_OFFSET = 0x20000
    const SEGMENT3_RADIO_ADDR = FLASH_BASE_ADDR + STM32_FLASH_OFFSET;  // 0x7B000 + 0x20000 = 0x9B000
    const SEGMENT4_RADIO_ADDR = STM32_FLASH_OFFSET;                     // 0x20000
    
    this.debugMessage(`STM32 Flash address offset: 0x${STM32_FLASH_OFFSET.toString(16)}`);
    this.debugMessage('Segment addresses for STM32 (matching read addresses):');
    this.debugMessage(`  Segment 1: buffer 0x${SEGMENT1_START.toString(16)} - 0x${SEGMENT1_END.toString(16)} (${SEGMENT1_END - SEGMENT1_START} bytes) Flash, radio addr = buffer addr`);
    this.debugMessage(`  Segment 2: buffer 0x${SEGMENT2_START.toString(16)} - 0x${SEGMENT2_END.toString(16)} (${SEGMENT2_END - SEGMENT2_START} bytes) Flash, radio addr = buffer addr`);
    this.debugMessage(`  Segment 3: buffer 0x${CODEPLUG_FLASH_PART_START.toString(16)} - 0x${CODEPLUG_FLASH_PART_END.toString(16)} to radio 0x${SEGMENT3_RADIO_ADDR.toString(16)} Flash`);
    this.debugMessage(`  Segment 4: buffer 0x${CUSTOM_DATA_START.toString(16)} - 0x${CUSTOM_DATA_END.toString(16)} SKIPPED (custom data preserved)`);
    
    // C# display commands for writing codeplug
    this.debugMessage('Sending CPS display commands...');
    await this.sendCommand(1);                                // Clear screen
    await this.sendCommand(2, 0, 0, 3, 1, 0, 'CPS');  // Line 1: "CPS"
    await this.sendCommand(2, 0, 16, 3, 1, 0, 'Writing');    // Line 2: "Writing"
    await this.sendCommand(2, 0, 32, 3, 1, 0, 'Codeplug');   // Line 3: "Codeplug"
    await this.sendCommand(3);                                // Render screen
    await this.sendCommand(6, 4);                             // Flash red LED
    await this.sendCommand(6, 2);                             // Save settings and VFOs
    
    this.commsBuffer.set(data);
    
    // Segment 1: Flash-emulated EEPROM (0x80 - 0x6000) - radio address = buffer address
    // On STM32, segments 1 & 2 use writeFlash (matching read which uses readFlash mode)
    this.debugMessage('=== Writing Segment 1 (STM32 Flash) ===');
    updateProgress(5, 'Writing codeplug... 5%');
    await this.writeFlash(SEGMENT1_START, this.commsBuffer.slice(SEGMENT1_START, SEGMENT1_END), (p) => {
      // Segment 1: 5% to 25% (20% range)
      const overallProgress = 5 + ((p / 100) * 20);
      updateProgress(overallProgress, `Writing codeplug... ${Math.round(overallProgress)}%`);
    });
    this.debugMessage('Segment 1 complete');
    
    // Segment 2: Flash-emulated EEPROM (0x7500 - 0xB000) - radio address = buffer address
    this.debugMessage('=== Writing Segment 2 (STM32 Flash) ===');
    updateProgress(25, 'Writing codeplug... 25%');
    await this.writeFlash(SEGMENT2_START, this.commsBuffer.slice(SEGMENT2_START, SEGMENT2_END), (p) => {
      // Segment 2: 25% to 40% (15% range)
      const overallProgress = 25 + ((p / 100) * 15);
      updateProgress(overallProgress, `Writing codeplug... ${Math.round(overallProgress)}%`);
    });
    this.debugMessage('Segment 2 complete');
    
    // Segment 3: Flash codeplug (buffer 0xB000 - 0x1EE60 to radio 0x9B000)
    // Radio address = 0x7B000 + 0x20000 = 0x9B000 (matching read address)
    this.debugMessage('=== Writing Segment 3 (Flash - extended channels, zones, contacts, TG lists) ===');
    updateProgress(40, 'Writing codeplug... 40%');
    await this.writeFlash(SEGMENT3_RADIO_ADDR, this.commsBuffer.slice(CODEPLUG_FLASH_PART_START, CODEPLUG_FLASH_PART_END), (p) => {
      // Segment 3: 40% to 75% (35% range)
      const overallProgress = 40 + ((p / 100) * 35);
      updateProgress(overallProgress, `Writing codeplug... ${Math.round(overallProgress)}%`);
    });
    this.debugMessage('Segment 3 complete');
    
    // Segment 4: Custom data (buffer 0x1EE60 - 0x20000 to radio 0x20000)
    // INTENTIONALLY SKIPPED - Custom data contains boot image, boot melody, and theme
    // These are written separately via writeBootImage(), writeTheme(), etc.
    // This allows codeplug writes to preserve user's custom boot screen and theme settings
    this.debugMessage('=== Skipping Segment 4 (Custom Data - boot image, melody, theme) ===');
    this.debugMessage('Custom data is preserved and can be written separately via dedicated functions');
    
    // Extended channel mode: write extended channel data to DMRID/VP flash area
    if (typeof EXTENDED_CHANNEL_MODE !== 'undefined' && EXTENDED_CHANNEL_MODE && this.extendedChannelData) {
      this.debugMessage('=== Writing Extended Channel Data (Scanner Mode) ===');
      const EXT_FLASH_START = SCANNER_LIMITS.EXT_CHANNEL_FLASH_START + STM32_FLASH_OFFSET; // 0x50000
      updateProgress(75, 'Writing extended channels...');
      await this.writeFlash(EXT_FLASH_START, this.extendedChannelData, (p) => {
        const overallProgress = 75 + ((p / 100) * 10);
        updateProgress(overallProgress, `Writing extended channels... ${Math.round(overallProgress)}%`);
      });
      this.debugMessage('Extended channel data write complete');
      
      // Write bitmap data for banks 13+ (beyond G77 buffer) to prevent phantom channels.
      // The firmware reads bitmaps for ALL 125 banks at specific flash addresses.
      // Banks 0-12 bitmaps are in the G77 buffer (written in segments 1/3).
      // Banks 13+ bitmaps are at flash addresses beyond the G77 buffer and must be
      // written separately, otherwise uninitialized flash (0xFF) makes the firmware
      // think ALL channels in those banks are valid, causing crashes when navigating
      // backwards from channel 1 to channel 16000.
      if (this._extendedBitmaps && this._extendedBitmaps.length > 0) {
        this.debugMessage(`=== Writing Extended Bank Bitmaps (${this._extendedBitmaps.length} banks) ===`);
        updateProgress(85, 'Writing extended bitmaps...');
        for (const bitmapEntry of this._extendedBitmaps) {
          await this.writeFlash(bitmapEntry.flashAddr, bitmapEntry.bitmap);
        }
        this.debugMessage('Extended bank bitmaps write complete');
      }
    }

    // Save settings and reboot
    updateProgress(95, 'Writing codeplug... 95%');
    this.debugMessage('Sending save settings command (option 0) to save and reboot...');
    await this.sendCommand(6, 0);
    
    this.debugMessage('===  WRITE CODEPLUG COMPLETE ===');
    updateProgress(100, 'Write complete');
  }

  /**
   * Read DMR ID database from radio
   * Automatically uses the correct protocol based on radio type and connection mode:
   * - MK22 HID mode: Uses page-based addressing with CWB command (bootloader protocol)
   * - MK22 CDC-ACM serial mode: Uses OpenGD77 serial protocol
   * - STM32: Uses OpenGD77 serial protocol with readFlashOrEEPROM
   */
  async readDMRDatabase(onProgress) {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }

    
    this.debugMessage('=== READ DMR DATABASE START ===');
    
    this.debugMessage(`Radio type: ${this.radioType}`);
    this.debugMessage(`HID mode: ${this.isHIDMode}`);

    this.reportProgress(0, 'Reading DMR ID database...');
    
    try {
      await this.initProtocol();
      
      // Protocol selection based on connection mode and radio type:
      // - HID mode (bootloader): Uses page-based CWB protocol (MK22 only)
      // - CDC-ACM serial mode: Uses OpenGD77 serial protocol (both MK22 and STM32)
      if (this.isHIDMode && this.radioType === CONFIG.RADIO_TYPES.MK22) {
        // MK22 HID bootloader mode uses page-based CWB protocol
        return await this.readDMRDatabaseMK22HID(onProgress);
      } else if (!this.isHIDMode && this.radioType === CONFIG.RADIO_TYPES.MK22) {
        // MK22 CDC-ACM serial mode uses serial protocol
        return await this.readDMRDatabaseMK22Serial(onProgress);
      } else {
        // STM32 radios use OpenGD77 serial protocol
        return await this.readDMRDatabaseSTM32(onProgress);
      }
      
    } catch (error) {
      this.debugMessage(`=== READ DMR DATABASE FAILED: ${error.message} ===`);
      this.reportProgress(0, 'DMR DB read failed');
      throw error;
    }
  }

  /**
   * Read DMR ID database from MK22 radio in CDC-ACM serial mode (GD-77, DM-1801, RD-5R)
   * Uses OpenGD77 serial protocol with flash reading
   */
  async readDMRDatabaseMK22Serial(onProgress) {
    this.debugMessage('=== MK22 SERIAL READ DMR DATABASE START ===');
    
    // DMR ID database is stored in SPI Flash starting at DMRID_START
    const DMRID_START = CONFIG.PROTOCOL.DMRID_START;  // 0x30000
    const DMRID_LENGTH = CONFIG.PROTOCOL.DMRID_END - CONFIG.PROTOCOL.DMRID_START;
    const DATA_MODE_READ_FLASH = CONFIG.PROTOCOL.DATA_MODE.READ_FLASH;
    
    this.debugMessage(`DMR ID radio address: 0x${DMRID_START.toString(16)}`);
    this.debugMessage(`Length: ${DMRID_LENGTH} bytes`);
    
    // Display status on radio screen
    await this.sendCommand(1);                                 // Clear screen
    await this.sendCommand(2, 0, 0, 3, 1, 0, 'CPS');   // Line 1
    await this.sendCommand(2, 0, 16, 3, 1, 0, 'Reading');     // Line 2
    await this.sendCommand(2, 0, 32, 3, 1, 0, 'DMR IDs');     // Line 3
    await this.sendCommand(3);                                 // Render
    await this.sendCommand(6, 3);                              // Flash green LED
    
    // Read DMR ID database from SPI Flash
    const dmrData = await this.readFlashOrEEPROM(DMRID_START, DMRID_LENGTH, DATA_MODE_READ_FLASH, (p) => {
      this.reportProgress(p, `Reading DMR IDs: ${Math.round(p)}%`);
      if (onProgress) onProgress(p);
    });
    
    // Close CPS screen
    await this.sendCommand(5);
    
    this.debugMessage('=== MK22 SERIAL READ DMR DATABASE COMPLETE ===');
    this.reportProgress(100, 'DMR DB read complete');
    
    return dmrData;
  }

  /**
   * Read DMR ID database from STM32 radio (MD-UV380, MD-9600, etc.)
   * Uses OpenGD77 serial protocol with flash reading
   * Based on DMRIDRead case in CodeplugComms.cs and DMRIDForm.cs
   */
  async readDMRDatabaseSTM32(onProgress) {
    this.debugMessage('===  READ DMR DATABASE START ===');
    
    // DMR ID database address - for STM32 needs STM32_FLASH_ADDRESS_OFFSET added
    // C# DMRIDForm.cs: startDataAddressInTheRadio = num + OpenGD77Form.STM32_FLASH_ADDRESS_OFFSET
    const DMRID_START = CONFIG.PROTOCOL.DMRID_START;  // 0x30000
    const STM32_FLASH_OFFSET = CONFIG.PROTOCOL.STM32_FLASH_OFFSET;  // 0x20000
    const STM32_DMRID_ADDR = DMRID_START + STM32_FLASH_OFFSET;  // 0x50000
    const DMRID_LENGTH = CONFIG.PROTOCOL.DMRID_END - CONFIG.PROTOCOL.DMRID_START;
    const DATA_MODE_READ_FLASH = CONFIG.PROTOCOL.DATA_MODE.READ_FLASH;
    
    this.debugMessage(`DMR ID buffer address: 0x${DMRID_START.toString(16)}`);
    this.debugMessage(`STM32 radio address: 0x${STM32_DMRID_ADDR.toString(16)} (with 0x${STM32_FLASH_OFFSET.toString(16)} offset)`);
    this.debugMessage(`Length: ${DMRID_LENGTH} bytes`);
    
    // Display status on radio screen
    await this.sendCommand(1);                                 // Clear screen
    await this.sendCommand(2, 0, 0, 3, 1, 0, 'CPS');   // Line 1
    await this.sendCommand(2, 0, 16, 3, 1, 0, 'Reading');     // Line 2
    await this.sendCommand(2, 0, 32, 3, 1, 0, 'DMR IDs');     // Line 3
    await this.sendCommand(3);                                 // Render
    await this.sendCommand(6, 3);                              // Flash green LED
    
    // Small delay to ensure command response is fully processed before bulk read
    await this.delay(50);
    
    // Read DMR ID data using flash mode from STM32 address
    const dmrData = await this.readFlashOrEEPROM(STM32_DMRID_ADDR, DMRID_LENGTH, DATA_MODE_READ_FLASH, (p) => {
      this.reportProgress(p, `Reading DMR DB: ${Math.round(p)}%`);
      if (onProgress) onProgress(p);
    });
    
    // Close CPS screen
    await this.sendCommand(5);
    await this.sendCommand(7);  // Restore GPS NMEA mode if previously stopped
    
    this.debugMessage('===  READ DMR DATABASE COMPLETE ===');
    this.reportProgress(100, 'DMR DB read complete');
    
    return dmrData;
  }

  /**
   * Write DMR ID database to radio
   * Automatically uses the correct protocol based on radio type and connection mode:
   * - MK22 HID mode: Uses page-based addressing with CWB command (bootloader protocol)
   * - MK22 CDC-ACM serial mode: Uses OpenGD77 serial protocol
   * - STM32: Uses OpenGD77 serial protocol with writeFlash
   */
  async writeDMRDatabase(data, options, onProgress) {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }

    const recordSize = options?.recordSize || 41;
    const useVPMemory = options?.useVPMemory || false;

    
    this.debugMessage('=== WRITE DMR DATABASE START ===');
    
    this.debugMessage(`Radio type: ${this.radioType}`);
    this.debugMessage(`HID mode: ${this.isHIDMode}`);
    this.debugMessage(`Data length: ${data.length} bytes`);
    this.debugMessage(`Record size: ${recordSize} bytes`);
    this.debugMessage(`Use VP memory: ${useVPMemory}`);

    this.reportProgress(0, 'Writing DMR ID database...');
    
    // Calculate split point for two-region write (from CPS DMRIDForm.cs)
    // First region: up to 0x40000 bytes at DMRID_START
    // Second region: remainder at VP address or standard address
    const HEADER_SIZE = CONFIG.PROTOCOL.DMRID_HEADER_SIZE;
    const BASE_SIZE = CONFIG.PROTOCOL.DMRID_BASE_SIZE;  // 262132
    const splitPoint = HEADER_SIZE + recordSize * Math.floor(BASE_SIZE / recordSize);
    
    const firstRegionData = data.slice(0, Math.min(data.length, splitPoint));
    const secondRegionData = data.length > splitPoint ? data.slice(splitPoint) : null;
    
    this.debugMessage(`Split point: ${splitPoint} bytes`);
    this.debugMessage(`First region: ${firstRegionData.length} bytes`);
    this.debugMessage(`Second region: ${secondRegionData ? secondRegionData.length + ' bytes' : 'none'}`);
    
    try {
      await this.initProtocol();
      
      // Protocol selection based on connection mode and radio type:
      // - HID mode (bootloader): Uses page-based CWB protocol (MK22 only)
      // - CDC-ACM serial mode: Uses OpenGD77 serial protocol (both MK22 and STM32)
      if (this.isHIDMode && this.radioType === CONFIG.RADIO_TYPES.MK22) {
        // MK22 HID bootloader mode uses page-based CWB protocol
        await this.writeDMRDatabaseMK22HID(firstRegionData, secondRegionData, useVPMemory, onProgress);
      } else if (!this.isHIDMode && this.radioType === CONFIG.RADIO_TYPES.MK22) {
        // MK22 CDC-ACM serial mode uses serial protocol
        await this.writeDMRDatabaseMK22Serial(firstRegionData, secondRegionData, useVPMemory, onProgress);
      } else {
        // STM32 radios use OpenGD77 serial protocol
        await this.writeDMRDatabaseSTM32(firstRegionData, secondRegionData, useVPMemory, onProgress);
      }
      
    } catch (error) {
      this.debugMessage(`=== WRITE DMR DATABASE FAILED: ${error.message} ===`);
      this.reportProgress(0, 'DMR DB write failed');
      throw error;
    }
  }

  /**
   * Write DMR ID database to MK22 radio in CDC-ACM serial mode (GD-77, DM-1801, RD-5R)
   * Uses OpenGD77 serial protocol with flash writing
   * Supports two-region write: first region at DMRID_START, second at VP/non-VP address
   */
  async writeDMRDatabaseMK22Serial(firstRegionData, secondRegionData, useVPMemory, onProgress) {
    this.debugMessage('=== MK22 SERIAL WRITE DMR DATABASE START ===');
    
    const DMRID_START = CONFIG.PROTOCOL.DMRID_START;  // 0x30000
    const totalLength = firstRegionData.length + (secondRegionData ? secondRegionData.length : 0);
    
    this.debugMessage(`DMR ID radio address: 0x${DMRID_START.toString(16)}`);
    this.debugMessage(`First region: ${firstRegionData.length} bytes`);
    this.debugMessage(`Second region: ${secondRegionData ? secondRegionData.length + ' bytes' : 'none'}`);
    
    // Display status on radio screen
    await this.sendCommand(1);                                 // Clear screen
    await this.sendCommand(2, 0, 0, 3, 1, 0, 'CPS');   // Line 1
    await this.sendCommand(2, 0, 16, 3, 1, 0, 'Writing');     // Line 2
    await this.sendCommand(2, 0, 32, 3, 1, 0, 'DMR IDs');     // Line 3
    await this.sendCommand(3);                                 // Render
    await this.sendCommand(6, 4);                              // Flash red LED
    
    // Write first region to DMRID_START
    await this.writeFlash(DMRID_START, firstRegionData, (p) => {
      const overallProgress = secondRegionData
        ? (p * firstRegionData.length / totalLength)
        : p;
      this.reportProgress(overallProgress, `Writing DMR IDs: ${Math.round(overallProgress)}%`);
      if (onProgress) onProgress(overallProgress);
    });
    
    // Write second region if present (from CPS DMRIDForm.cs two-region write)
    if (secondRegionData) {
      const secondAddress = useVPMemory
        ? CONFIG.PROTOCOL.DMRID_VP_ADDRESS      // 0x8F400
        : CONFIG.PROTOCOL.DMRID_NO_VP_ADDRESS;  // 0xB8000
      this.debugMessage(`Writing second region to 0x${secondAddress.toString(16)} (${secondRegionData.length} bytes)`);
      
      const firstRegionProgress = (firstRegionData.length / totalLength) * 100;
      await this.writeFlash(secondAddress, secondRegionData, (p) => {
        const overallProgress = firstRegionProgress + (p * secondRegionData.length / totalLength);
        this.reportProgress(overallProgress, `Writing DMR IDs: ${Math.round(overallProgress)}%`);
        if (onProgress) onProgress(overallProgress);
      });
    }
    
    // Reinitialize DMR ID cache on radio
    await this.sendCommand(6, 0);  // Save settings and reboot
    
    this.debugMessage('=== MK22 SERIAL WRITE DMR DATABASE COMPLETE ===');
    this.reportProgress(100, 'DMR DB write complete');
  }

  /**
   * Write DMR ID database to STM32 radio (MD-UV380, MD-9600, etc.)
   * Uses OpenGD77 serial protocol with flash writing
   * Based on DMRIDWrite case in CodeplugComms.cs and DMRIDForm.cs
   * Supports two-region write with STM32_FLASH_OFFSET applied to both addresses
   */
  async writeDMRDatabaseSTM32(firstRegionData, secondRegionData, useVPMemory, onProgress) {
    this.debugMessage('===  WRITE DMR DATABASE START ===');
    
    // DMR ID database address - for STM32 needs STM32_FLASH_ADDRESS_OFFSET added
    // C# DMRIDForm.cs: startDataAddressInTheRadio = num + OpenGD77Form.STM32_FLASH_ADDRESS_OFFSET
    const DMRID_START = CONFIG.PROTOCOL.DMRID_START;  // 0x30000
    const STM32_FLASH_OFFSET = CONFIG.PROTOCOL.STM32_FLASH_OFFSET;  // 0x20000
    const STM32_DMRID_ADDR = DMRID_START + STM32_FLASH_OFFSET;  // 0x50000
    const totalLength = firstRegionData.length + (secondRegionData ? secondRegionData.length : 0);
    
    this.debugMessage(`DMR ID buffer address: 0x${DMRID_START.toString(16)}`);
    this.debugMessage(`STM32 radio address: 0x${STM32_DMRID_ADDR.toString(16)} (with 0x${STM32_FLASH_OFFSET.toString(16)} offset)`);
    this.debugMessage(`First region: ${firstRegionData.length} bytes`);
    this.debugMessage(`Second region: ${secondRegionData ? secondRegionData.length + ' bytes' : 'none'}`);
    
    // Display status on radio screen
    await this.sendCommand(1);                                 // Clear screen
    await this.sendCommand(2, 0, 0, 3, 1, 0, 'CPS');   // Line 1
    await this.sendCommand(2, 0, 16, 3, 1, 0, 'Writing');     // Line 2
    await this.sendCommand(2, 0, 32, 3, 1, 0, 'DMR IDs');     // Line 3
    await this.sendCommand(3);                                 // Render
    await this.sendCommand(6, 4);                              // Flash red LED
    
    // Write first region to STM32 DMRID address
    await this.writeFlash(STM32_DMRID_ADDR, firstRegionData, (p) => {
      const overallProgress = secondRegionData
        ? (p * firstRegionData.length / totalLength)
        : p;
      this.reportProgress(overallProgress, `Writing DMR DB: ${Math.round(overallProgress)}%`);
      if (onProgress) onProgress(overallProgress);
    });
    
    // Write second region if present (from CPS DMRIDForm.cs two-region write)
    // STM32 radios need STM32_FLASH_OFFSET added to second region address too
    if (secondRegionData) {
      const baseSecondAddress = useVPMemory
        ? CONFIG.PROTOCOL.DMRID_VP_ADDRESS      // 0x8F400
        : CONFIG.PROTOCOL.DMRID_NO_VP_ADDRESS;  // 0xB8000
      const secondAddress = baseSecondAddress + STM32_FLASH_OFFSET;
      this.debugMessage(`Writing second region to 0x${secondAddress.toString(16)} (${secondRegionData.length} bytes)`);
      
      const firstRegionProgress = (firstRegionData.length / totalLength) * 100;
      await this.writeFlash(secondAddress, secondRegionData, (p) => {
        const overallProgress = firstRegionProgress + (p * secondRegionData.length / totalLength);
        this.reportProgress(overallProgress, `Writing DMR DB: ${Math.round(overallProgress)}%`);
        if (onProgress) onProgress(overallProgress);
      });
    }
    
    // Reinitialize DMR ID cache on radio
    // This is done by closing CPS mode which triggers dmrIDCacheInit()
    await this.sendCommand(5);
    await this.sendCommand(7);  // Restore GPS NMEA mode if previously stopped
    
    this.debugMessage('===  WRITE DMR DATABASE COMPLETE ===');
    this.reportProgress(100, 'DMR DB write complete');
  }

  // ==============  (TYT Radio) Serial Protocol Methods ==============
  // Based on OpenGD77Comms.cs for STM32 radios like MD-UV380, MD-9600, etc.

  /**
   * Read flash or EEPROM data (STM32 serial protocol)
   * This is used for STM32-based radios via serial port emulation over USB
   */
  async readFlashOrEEPROM(startAddress, length, mode, onProgress)
   {
    if (!this.connected)
    {
      throw new Error('Not connected to radio');
    }

    this.debugMessage('=== readFlashOrEEPROM ===');
    this.debugMessage(`Start address: 0x${startAddress.toString(16)}, Length: ${length} bytes, Mode: ${mode}`);
    
    this.reportProgress(0, 'Reading data...');
    
    const buffer = new Uint8Array(length);
    let currentAddress = startAddress;
    let bufferPosition = 0;
    let lastProgress = 0;
    let readCount = 0;
    
    try {
      while (bufferPosition < length) {
        let readLength = length - bufferPosition;
        // Use the configured USB buffer size (1024 for modern firmware, 32 for older)
        if (readLength > this.usbBufferSize) readLength = this.usbBufferSize;
        
        // Build read command: R, mode, address (4 bytes), length (2 bytes)
        const readCmd = new Uint8Array([
          0x52, // 'R' - Read command
          mode,
          (currentAddress >> 24) & 0xFF,
          (currentAddress >> 16) & 0xFF,
          (currentAddress >> 8) & 0xFF,
          currentAddress & 0xFF,
          (readLength >> 8) & 0xFF,
          readLength & 0xFF
        ]);
        
        // Log first few reads in detail, then periodically
        if (readCount < 50 || readCount % 100 === 0) 
        {
          this.debugMessage(`Read #${readCount}: addr=0x${currentAddress.toString(16)}, len=${readLength}`);
          this.debugLog(`Read command #${readCount}`, readCmd);
        }
        
        await this.sendData(readCmd);
        // Response format: [0x52, lengthHi, lengthLo, ...data]
        // Expect 3 header bytes + readLength data bytes
        const response = await this.receiveData(5000, readLength + 3);
        
        // Check for empty or malformed response
        if (!response || response.length === 0)
        {
          this.debugMessage(`=== READ ERROR at address 0x${currentAddress.toString(16)} ===`);
          this.debugMessage(`Empty response received (no data from radio)`);
          throw new Error(`Read error at address 0x${currentAddress.toString(16)}: No response from radio`);
        }
        
        if (readCount < 3 || readCount % 100 === 0)
        {
          this.debugLog(`Read response #${readCount}`, response);
          this.debugMessage(`Response[0]=0x${(response[0] !== undefined ? response[0].toString(16).padStart(2, '0') : 'undefined')} (expected: 0x52 = 'R')`);
        }
        
        if (response[0] === 0x52) { // 'R' - Read response
          const responseLength = (response[1] << 8) + response[2];
          
          if (readCount < 3)
            {
            this.debugMessage(`Response length field: ${responseLength} bytes`);
          }
          
          // Validate response length doesn't exceed what we requested or the response buffer
          // (matches C# OpenGD77Comms.cs bounds: data starts at offset 3, max 'size' bytes)
          const safeLength = Math.min(responseLength, readLength, response.length - 3);
          if (safeLength !== responseLength && readCount < 3) 
          {
            this.debugMessage(`Warning: Response length ${responseLength} clamped to ${safeLength}`);
          }
          
          for (let i = 0; i < safeLength; i++) {
            buffer[bufferPosition++] = response[i + 3];
          }
          currentAddress += safeLength;
          
          const progress = (bufferPosition / length) * 100;
          if (Math.floor(progress) !== lastProgress) {
            lastProgress = Math.floor(progress);
            this.reportProgress(progress, `Reading: ${Math.round(progress)}%`);
            if (onProgress) onProgress(progress);
          }
        } else {
          this.debugMessage(`===  READ ERROR at address 0x${currentAddress.toString(16)} ===`);
          this.debugMessage(`Unexpected response[0]: 0x${(response[0] !== undefined ? response[0].toString(16).padStart(2, '0') : 'undefined')} (expected: 0x52)`);
          this.debugLog('Failed read response', response);
          throw new Error(`Read error at address 0x${currentAddress.toString(16)}`);
        }
        
        readCount++;
      }
      
      this.debugMessage(`===  READ FLASH/EEPROM COMPLETE ===`);
      this.debugMessage(`Total reads: ${readCount}, Total bytes: ${bufferPosition}`);
      this.reportProgress(100, 'Read complete');
      return buffer;
      
    } catch (error) {
      this.debugMessage(`===  READ FAILED: ${error.message} ===`);
      this.reportProgress(0, 'Read failed');
      throw error;
    }
  }

  /**
   * Get the write command character for the current radio type
   * MK22 radios use 'W' (0x57) for write commands
   * STM32 radios use 'X' (0x58) for write commands - 'W' is a fake/echo command!
   * Reference: STM32 firmware usb_com.c handleCPSRequest():
   *   case 'X': cpsHandleWriteCommand();  // Real write
   *   case 'W': // Fake write - just echoes back
   */
  getWriteCommandChar() {
    if (this.radioType === CONFIG.RADIO_TYPES.STM32) 
    {
      return 'X'.charCodeAt(0);//0x58; // 'X' for STM32 radios
    }
    return 'W'.charCodeAt(0); // 'W' for MK22 radios
  }

  /**
   * Prepare flash sector for writing
   *  for command byte
   */
  async flashWritePrepareSector(address) {
    const sector = Math.floor(address / CONFIG.PROTOCOL.STM32_SECTOR_SIZE);
    const writeChar = this.getWriteCommandChar();
    
    this.debugMessage(`Flash: Preparing sector ${sector} for address 0x${address.toString(16)} (cmd: 0x${writeChar.toString(16)})`);
    
    const prepareCmd = new Uint8Array([
      writeChar,  
      0x01, // Prepare sector subcommand
      (sector >> 16) & 0xFF,
      (sector >> 8) & 0xFF,
      sector & 0xFF
    ]);
    
    this.debugLog('Flash prepare sector command', prepareCmd);
    
    await this.sendData(prepareCmd);
   // console.log("flashWritePrepareSector " + Array.from(prepareCmd).map(b => b.toString(16).padStart(2, '0')).join(' '));


    const response = await this.receiveData();
    
    this.debugLog('Flash prepare sector response', response);
    
    if (response[0] === writeChar && response[1] === 0x01) {
      this.dataSector = sector;
      this.debugMessage(`Flash sector ${sector} prepared successfully`);
      return true;
    }
    this.debugMessage(`Flash sector ${sector} prepare FAILED`);
    return false;
  }

  /**
   * Send flash data 
   */
  async flashSendData(address, data) {
    const len = data.length;
    const writeChar = this.getWriteCommandChar();
    const sendCmd = new Uint8Array(8 + len);
    
    sendCmd[0] = writeChar; 
    sendCmd[1] = 0x02; // Send data subcommand
    sendCmd[2] = (address >> 24) & 0xFF;
    sendCmd[3] = (address >> 16) & 0xFF;
    sendCmd[4] = (address >> 8) & 0xFF;
    sendCmd[5] = address & 0xFF;
    sendCmd[6] = (len >> 8) & 0xFF;
    sendCmd[7] = len & 0xFF;
    sendCmd.set(data, 8);

    //console.log("flashSendData " + Array.from(sendCmd).map(b => b.toString(16).padStart(2, '0')).join(' '));
    
    const shouldLog = address % 1024 === 0;
    if (shouldLog) {
      this.debugMessage(`Flash: Sending ${len} bytes to address 0x${address.toString(16)}`);
    }
    
    await this.sendData(sendCmd);
    const response = await this.receiveData();
    
    const success = response[0] === writeChar && response[1] === 0x02;
    if (!success) {
      this.debugMessage(`Flash: Send data FAILED at address 0x${address.toString(16)}`);
      this.debugLog('Failed flash send data response', response);
    } else if (shouldLog) {
      this.debugMessage(`Flash: Send data OK at address 0x${address.toString(16)}`);
    }
    
    return success;
  }

  /**
   * Write flash sector 
   * 
   */
  async flashWriteSector() {
    const writeChar = this.getWriteCommandChar();
    this.debugMessage(`Flash: Writing sector ${this.dataSector} (cmd: 0x${writeChar.toString(16)})`);
    
    const writeCmd = new Uint8Array([writeChar, 0x03]); // Write sector subcommand
    
    await this.sendData(writeCmd);

    //console.log("flashWriteSector " + Array.from(writeCmd).map(b => b.toString(16).padStart(2, '0')).join(' '));


    const response = await this.receiveData();
    
    const success = response[0] === writeChar && response[1] === 0x03;
    this.dataSector = -1;
    
    if (success) {
      this.debugMessage('Flash sector write completed successfully');
    } else {
      this.debugMessage('Flash sector write FAILED');
      this.debugLog('Flash write sector response', response);
    }
    
    return success;
  }

  /**
   * Write to flash memory 
   */
  async writeFlash(startAddress, data, onProgress) {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }

    this.reportProgress(0, 'Writing flash...');
    this.dataSector = -1;
    
    let currentAddress = startAddress;
    let dataPosition = 0;
    let lastProgress = 0;
    const totalLength = data.length;
    
    try {
      while (dataPosition < totalLength) {
        let writeLength = totalLength - dataPosition;
        if (writeLength > this.usbBufferSize) writeLength = this.usbBufferSize;
        
        // Prepare sector if needed
        if (this.dataSector === -1) {
          if (!await this.flashWritePrepareSector(currentAddress)) {
            throw new Error('Failed to prepare flash sector');
          }
        }
        
        // Calculate how much we can write before sector boundary
        let bytesToWrite = 0;
        for (let i = 0; i < writeLength; i++) {
          bytesToWrite++;
          // Check if next byte position would be in a different sector
          if (this.dataSector !== Math.floor((currentAddress + bytesToWrite) / CONFIG.PROTOCOL.STM32_SECTOR_SIZE)) {
            break;
          }
        }
        if (bytesToWrite === 0) bytesToWrite = writeLength;
        
        const chunkData = data.slice(dataPosition, dataPosition + bytesToWrite);
        
        if (!await this.flashSendData(currentAddress, chunkData)) {
          throw new Error('Failed to send flash data');
        }
        
        const progress = (dataPosition / totalLength) * 100;
        if (Math.floor(progress) !== lastProgress) {
          lastProgress = Math.floor(progress);
          this.reportProgress(progress, `Writing: ${Math.round(progress)}%`);
          if (onProgress) onProgress(progress);
        }
        
        currentAddress += bytesToWrite;
        dataPosition += bytesToWrite;
        
        // Write sector if we crossed a boundary
        if (this.dataSector !== Math.floor(currentAddress / CONFIG.PROTOCOL.STM32_SECTOR_SIZE)) {
          if (!await this.flashWriteSector()) {
            throw new Error('Failed to write flash sector');
          }
        }
      }
      
      // Write final sector if needed
      if (this.dataSector !== -1) {
        if (!await this.flashWriteSector()) {
          throw new Error('Failed to write final flash sector');
        }
      }
      
      this.reportProgress(100, 'Flash write complete');
      
    } catch (error) {
      this.reportProgress(0, 'Flash write failed');
      throw error;
    }
  }

  /**
   * Write to EEPROM 
   */
  async writeEEPROM(startAddress, data, onProgress) {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }

    this.reportProgress(0, 'Writing EEPROM...');
    const writeChar = this.getWriteCommandChar();
    
    let currentAddress = startAddress;
    let dataPosition = 0;
    let lastProgress = 0;
    const totalLength = data.length;
    let currentSector = -1;
    
    try {
      while (dataPosition < totalLength) {
        let writeLength = totalLength - dataPosition;
        if (writeLength > this.usbBufferSize) writeLength = this.usbBufferSize;
        
        if (currentSector === -1) {
          currentSector = Math.floor(currentAddress / 128);
        }
        
        // Calculate bytes we can write in this sector
        let bytesToWrite = 0;
        for (let i = 0; i < writeLength; i++) {
          bytesToWrite++;
          if (currentSector !== Math.floor((currentAddress + bytesToWrite) / 128)) {
            currentSector = -1;
            break;
          }
        }
        
        // Build EEPROM write command
        const writeCmd = new Uint8Array(8 + bytesToWrite);
        writeCmd[0] = writeChar; 
        writeCmd[1] = 0x04; // EEPROM write subcommand
        writeCmd[2] = (currentAddress >> 24) & 0xFF;
        writeCmd[3] = (currentAddress >> 16) & 0xFF;
        writeCmd[4] = (currentAddress >> 8) & 0xFF;
        writeCmd[5] = currentAddress & 0xFF;
        writeCmd[6] = (bytesToWrite >> 8) & 0xFF;
        writeCmd[7] = bytesToWrite & 0xFF;
        
        for (let i = 0; i < bytesToWrite; i++) {
          writeCmd[8 + i] = data[dataPosition + i];
        }
        
        await this.sendData(writeCmd);
        const response = await this.receiveData();
        
        if (response[0] === writeCmd[0] && response[1] === writeCmd[1]) {
          const progress = (dataPosition / totalLength) * 100;
          if (Math.floor(progress) !== lastProgress) {
            lastProgress = Math.floor(progress);
            this.reportProgress(progress, `Writing EEPROM: ${Math.round(progress)}%`);
            if (onProgress) onProgress(progress);
          }
          currentAddress += bytesToWrite;
          dataPosition += bytesToWrite;
        } else {
          throw new Error(`EEPROM write error at address 0x${currentAddress.toString(16)}`);
        }
      }
      
      this.reportProgress(100, 'EEPROM write complete');
      
    } catch (error) {
      this.reportProgress(0, 'EEPROM write failed');
      throw error;
    }
  }

  async tellRadioCpsIsConnected() {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }

    this.debugMessage('=== READ RADIO INFO START ===');
    const readCmd = new Uint8Array(['C'.charCodeAt(0),0xFE]);
    await this.sendData(readCmd);
    const response = await this.receiveData(5000, 2);

  }


  // ============== Calibration and Radio Info Methods ==============

  /**
   * Read radio information from radio
   * Returns hardware and firmware details
   * Works for both MK22 and STM32 radios
   */
  async readRadioInfo() {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }

    this.debugMessage('=== READ RADIO INFO START ===');
    
    try {
      //await this.initProtocol();
      
      const DATA_MODE_READ_RADIO_INFO = CONFIG.PROTOCOL.DATA_MODE.READ_RADIO_INFO;
      const RADIO_INFO_SIZE = CONFIG.PROTOCOL.RADIO_INFO_SIZE;
      
      let infoBuffer;
      
      // Use CDC-ACM serial protocol for non-HID mode (applies to BOTH MK22 and STM32)
     
      // CDC-ACM Serial mode: Use serial protocol with mode 9 (Radio Info)
      // Both MK22 and STM32 use the same protocol in serial mode
      infoBuffer = await this.readFlashOrEEPROM(0, RADIO_INFO_SIZE, DATA_MODE_READ_RADIO_INFO);
      await this.sendCommand(5); // Close CPS
    
      
      // Parse radio info structure
      const view = new DataView(infoBuffer.buffer);
      const radioInfo = {
        structVersion: view.getUint32(0, true),
        radioType: view.getUint32(4, true),
        gitRevision: this.extractString(infoBuffer, 8, 16),
        buildDateTime: this.extractString(infoBuffer, 24, 16),
        flashId: view.getUint32(40, true),
        features: view.getUint16(44, true)
      };
      
      // Decode radio type
      const radioTypes = {
        0: 'GD-77',
        1: 'GD-77S',
        2: 'DM-1801',
        3: 'RD-5R',
        4: 'DM-1801A',
        5: 'MD-9600',
        6: 'MD-UV380',
        7: 'MD-380',
        8: 'DM-1701',
        9: 'MD-2017',
        10: 'DM-1701 RGB',
        11: 'DM-32',
        12: 'UV008'
      };
      radioInfo.radioTypeName = radioTypes[radioInfo.radioType] || `Unknown (${radioInfo.radioType})`;
      
      // Decode features
      radioInfo.featureFlags = {
        inverseVideo: !!(radioInfo.features & 0x01),
        voicePromptsInDMRIDSlot: !!(radioInfo.features & 0x02),
        voicePromptsLoaded: !!(radioInfo.features & 0x04)
      };
      
      this.debugMessage(`=== READ RADIO INFO COMPLETE ===`);
      this.debugMessage(`Radio: ${radioInfo.radioTypeName}, Git: ${radioInfo.gitRevision}`);
      
      // Store radioInfo for use by other methods (e.g., getRadioModel)
      this.radioInfo = radioInfo;
      
      // Auto-detect platform type based on firmware-reported radio type
      // Firmware radio type codes (from uiGlobals.h RADIO_TYPE enum):
      //   0-4 = MK22 platform: GD-77(0), GD-77S(1), DM-1801(2), RD-5R(3), DM-1801A(4)
      //   5+  = STM32 platform: MD-9600(5), MD-UV380(6), MD-380(7), DM-1701(8), MD-2017(9), DM-1701 RGB(10)
      const FIRST_STM32_RADIO_TYPE = 5;  // MD-9600 is the first STM32-based radio type
      const detectedPlatform = radioInfo.radioType >= FIRST_STM32_RADIO_TYPE ? CONFIG.RADIO_TYPES.STM32 : CONFIG.RADIO_TYPES.MK22;
      
      if (this.radioType !== detectedPlatform) {
        // Log the platform switch for debugging - this is expected behavior when auto-detecting
        const previousType = this.radioType;
        this.radioType = detectedPlatform;
        
        // Log and save the auto-detected type
        this.debugMessage(`Auto-detecting platform: firmware reports type ${radioInfo.radioType} (${radioInfo.radioTypeName})`);
        this.debugMessage(`Platform changed from ${previousType} to ${detectedPlatform} based on firmware detection`);
        //console.log(`Radio platform auto-detected: ${radioInfo.radioTypeName} → ${detectedPlatform}`);
        
        // Save the auto-detected type so it persists for future sessions
        Utils.storage.set(CONFIG.STORAGE.RADIO_TYPE, detectedPlatform);
      }
      
      return radioInfo;
      
    } catch (error) {
      this.debugMessage(`=== READ RADIO INFO FAILED: ${error.message} ===`);
      throw error;
    }
  }

  /**
   * Extract null-terminated string from buffer
   */
  extractString(buffer, offset, maxLength) {
    let str = '';
    for (let i = 0; i < maxLength; i++) {
      const char = buffer[offset + i];
      if (char === 0) break;
      str += String.fromCharCode(char);
    }
    return str;
  }

  /**
   * Read screen capture from radio (STM32 only)
   * Returns the current display buffer as image data
   * 
   * Screen Buffer Format (128x64 monochrome, 1024 bytes total):
   * - Organized as 8 horizontal "stripes", each 128 bytes
   * - Each stripe represents 8 rows of pixels (one byte per column)
   * - Each byte contains 8 vertical pixels, LSB = top pixel of the 8-pixel column
   * - Byte index: (y >> 3) * 128 + x, bit position: y & 7
   * 
   * IMPORTANT: Do NOT call initProtocol() before reading the screen buffer!
   * initProtocol() sends command 0 which enters CPS mode and overwrites the
   * current display with a "CPS" screen, corrupting the capture.
   * Reference: Original C# CPS does not call sendCommand(0) for screengrab.
   */
  async readScreenCapture() {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }

    if (this.radioType !== CONFIG.RADIO_TYPES.STM32) {
      throw new Error('Screen capture is only supported on STM32 radios');
    }

    this.debugMessage('=== READ SCREEN CAPTURE START ===');
    
    try {
      // NOTE: We intentionally do NOT call initProtocol() here!
      // initProtocol() sends command 0 (CPS mode) which would overwrite
      // the current screen content with the CPS screen before we can capture it.
      // The original C# CPS also does not send command 0 for screengrab.
      
      const DATA_MODE_READ_SCREEN = CONFIG.PROTOCOL.DATA_MODE.READ_SCREEN_GRAB;
      // MD-9600 display is 128x64 pixels, 1 bit per pixel = 1024 bytes
      const SCREEN_BUFFER_SIZE = 1024;
      
      const screenBuffer = await this.readFlashOrEEPROM(0, SCREEN_BUFFER_SIZE, DATA_MODE_READ_SCREEN);
      
      // NOTE: We also do NOT send command 5 (close CPS screen) since we never
      // entered CPS mode in the first place.
      
      this.debugMessage('=== READ SCREEN CAPTURE COMPLETE ===');
      
      return screenBuffer;
      
    } catch (error) {
      this.debugMessage(`=== READ SCREEN CAPTURE FAILED: ${error.message} ===`);
      throw error;
    }
  }

  // ============== Satellite TLE Methods ==============

  /**
   * Decompress TLE text using OpenGD77 compression format
   * Inverse of compressTLEText
   */
  decompressTLEText(compressed) {
    const TLE_LUT = '0123456789. +-*';
    let result = '';
    let i = 0;
    
    while (i < compressed.length) {
      const byte = compressed[i++];
      
      if (byte === 0xFF && i < compressed.length) {
        // Escape sequence - next byte is raw ASCII
        result += String.fromCharCode(compressed[i++]);
      } else if (byte === 0x00) {
        // End marker or null padding - stop
        break;
      } else {
        // Packed nibbles
        const high = (byte >> 4) & 0x0F;
        const low = byte & 0x0F;
        if (high < TLE_LUT.length) result += TLE_LUT[high];
        if (low < TLE_LUT.length) result += TLE_LUT[low];
      }
    }
    
    return result;
  }

  /**
   * Compress TLE text using OpenGD77 compression format
   * Based on compressTLEText in OpenGD77Form.cs
   */
  compressTLEText(text) {
    const TLE_LUT = '0123456789. +-*';
    const result = [];
    let i = 0;
    
    while (i < text.length) {
      const char1 = text.charAt(i);
      const idx1 = TLE_LUT.indexOf(char1);
      
      if (idx1 >= 0 && i + 1 < text.length) {
        const char2 = text.charAt(i + 1);
        const idx2 = TLE_LUT.indexOf(char2);
        
        if (idx2 >= 0) {
          // Pack two characters into one byte (high nibble + low nibble)
          result.push((idx1 << 4) | idx2);
          i += 2;
          continue;
        }
      }
      
      // Non-compressible character
      result.push(0xFF); // Escape marker
      result.push(char1.charCodeAt(0));
      i++;
    }
    
    return new Uint8Array(result);
  }

  /**
   * Read satellite data from radio
   * Automatically uses the correct protocol based on radio type
   */
  async readSatelliteData(onProgress) {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }

  
    this.debugMessage('=== READ SATELLITE DATA START ===');
    this.debugMessage(`Radio type: ${this.radioType}`);
    this.reportProgress(0, 'Reading satellite data...');
    
    try {
      await this.initProtocol();
      
      // Satellite data is stored at address 0x0 in the custom data segment
      // For STM32, this maps to flash address 0x0 in Flash mode
      // For MK22, this is read from the codeplug custom data area
      const SATELLITE_DATA_LENGTH = 2520; // 25 satellites × ~100 bytes each
      let satelliteBuffer;
      
      // Use serial protocol for both STM32 and MK22 in CDC-ACM mode
      if (this.useSerialProtocol()) {
        // Display status on radio screen
        await this.sendCommand(1);
        await this.sendCommand(2, 0, 0, 3, 1, 0, 'CPS');
        await this.sendCommand(2, 0, 16, 3, 1, 0, 'Reading');
        await this.sendCommand(2, 0, 32, 3, 1, 0, 'Satellites');
        await this.sendCommand(3);
        await this.sendCommand(6, 3);
        
        // Small delay to ensure command response is fully processed before bulk read
        await this.delay(50);
        
        // Read satellite data from Flash address 0x0 (custom data area)
        const DATA_MODE_READ_FLASH = CONFIG.PROTOCOL.DATA_MODE.READ_FLASH;
        satelliteBuffer = await this.readFlashOrEEPROM(0, SATELLITE_DATA_LENGTH, DATA_MODE_READ_FLASH, (p) => {
          this.reportProgress(p, `Reading satellites: ${Math.round(p)}%`);
          if (onProgress) onProgress(p);
        });
        
        await this.sendCommand(5);
      } else 
        {
        // MK22 HID bootloader mode - use page-based protocol
        const CUSTOM_DATA_START = 0x1EE60;
        satelliteBuffer = await this.readCodeplugData(CUSTOM_DATA_START, SATELLITE_DATA_LENGTH, (p) => {
          this.reportProgress(p, `Reading satellites: ${Math.round(p)}%`);
          if (onProgress) onProgress(p);
        });
      }
      
      // Parse satellite data from buffer
      const satellites = this.parseSatelliteBuffer(satelliteBuffer);
      
      this.debugMessage(`=== READ SATELLITE DATA COMPLETE ===`);
      this.debugMessage(`Parsed ${satellites.length} satellites`);
      this.reportProgress(100, 'Satellite data read complete');
      
      return satellites;
      
    } catch (error) {
      this.debugMessage(`=== READ SATELLITE DATA FAILED: ${error.message} ===`);
      this.reportProgress(0, 'Satellite read failed');
      throw error;
    }
  }

  /**
   * Read data from codeplug area (helper for MK22)
   * Uses the correct protocol based on connection mode:
     * - CDC-ACM serial mode: Uses readFlashOrEEPROM
   */
  async readCodeplugData(startAddress, length, onProgress) {
    // In CDC-ACM serial mode, use the serial protocol
    if (!this.isHIDMode) {
      // Use SPI Flash read mode for custom data areas
      const DATA_MODE_READ_FLASH = CONFIG.PROTOCOL.DATA_MODE.READ_FLASH;
      return await this.readFlashOrEEPROM(startAddress, length, DATA_MODE_READ_FLASH, onProgress);
    }
  }

  /**
   * Parse satellite data buffer into satellite objects
   * Based on codeplugSatelliteData_t structure from satellite.h
   */
  parseSatelliteBuffer(buffer) {
    const satellites = [];
    const RECORD_SIZE = 100; // Approximate size per satellite entry
    const MAX_SATELLITES = CONFIG.LIMITS.MAX_SATELLITES;
    
    let offset = 0;
    
    for (let i = 0; i < MAX_SATELLITES && offset + 8 < buffer.length; i++) {
      // Read satellite name (8 bytes)
      let name = '';
      for (let j = 0; j < 8; j++) {
        const char = buffer[offset + j];
        if (char !== 0 && char !== 0xFF) {
          name += String.fromCharCode(char);
        }
      }
      name = name.trim();
      
      // Skip if name is empty (no more satellites)
      if (!name || name.length === 0) {
        break;
      }
      
      offset += 8;
      
      // Read compressed TLE line 1 (12 bytes typically)
      const tle1Len = buffer[offset++];
      let tleLine1 = '';
      if (tle1Len > 0 && tle1Len < 50) {
        const compressedTLE1 = buffer.slice(offset, offset + tle1Len);
        tleLine1 = this.decompressTLEText(compressedTLE1);
        offset += tle1Len;
      }
      
      // Read compressed TLE line 2 (28 bytes typically)
      const tle2Len = buffer[offset++];
      let tleLine2 = '';
      if (tle2Len > 0 && tle2Len < 50) {
        const compressedTLE2 = buffer.slice(offset, offset + tle2Len);
        tleLine2 = this.decompressTLEText(compressedTLE2);
        offset += tle2Len;
      }
      
      // Read frequencies (4 bytes each, big-endian Hz) and convert to MHz
      const readFrequencyMHz = () => {
        const hz = (buffer[offset] << 24) | (buffer[offset+1] << 16) | (buffer[offset+2] << 8) | buffer[offset+3];
        offset += 4;
        return hz / 1000000; // Convert Hz to MHz
      };
      
      // Read CTCSS value (2 bytes, big-endian, stored as value × 10)
      const readCtcssFrequency = () => {
        const rawVal = (buffer[offset] << 8) | buffer[offset+1];
        offset += 2;
        return rawVal / 10; // Convert to actual CTCSS frequency
      };
      
      const rx1 = readFrequencyMHz();
      const tx1 = readFrequencyMHz();
      const txCtcss = readCtcssFrequency();
      const armCtcss = readCtcssFrequency();
      const rx2 = readFrequencyMHz();
      const tx2 = readFrequencyMHz();
      const rx3 = readFrequencyMHz();
      const tx3 = readFrequencyMHz();
      
      // Read APRS config name (8 bytes or 24 bytes additional data)
      let aprsConfig = '';
      for (let j = 0; j < 24 && offset + j < buffer.length; j++) {
        const char = buffer[offset + j];
        if (char !== 0 && char !== 0xFF && j < 8) {
          aprsConfig += String.fromCharCode(char);
        }
      }
      offset += 24;
      
      satellites.push({
        name,
        catalogueNumber: '',
        rx1,
        tx1,
        txCtcss,
        armCtcss,
        rx2,
        tx2,
        rx3,
        tx3,
        aprsConfig: aprsConfig.trim(),
        tle: {
          line1: tleLine1,
          line2: tleLine2
        }
      });
    }
    
    return satellites;
  }

  /**
   * Write satellite TLE data to radio
   * Supports both MK22 and STM32 radios
   * Based on satellite data writing in OpenGD77Form.cs
   */
  async writeSatelliteTLEs(satellites, onProgress) {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }


    this.debugMessage('=== WRITE SATELLITE DATA START ===');

    this.debugMessage(`Radio type: ${this.radioType}`);
    this.debugMessage(`Satellites to write: ${satellites.length}`);

    this.reportProgress(0, 'Writing satellite data...');
    
    try {
      // Initialize protocol
      await this.initProtocol();
      
      // Display status on radio screen for serial mode (STM32 and MK22 CDC-ACM)
      if (this.useSerialProtocol()) {
        await this.sendCommand(1);                                  // Clear screen
        await this.sendCommand(2, 0, 0, 3, 1, 0, 'CPS');     // Line 1
        await this.sendCommand(2, 0, 16, 3, 1, 0, 'Writing');      // Line 2
        await this.sendCommand(2, 0, 32, 3, 1, 0, 'Satellites');   // Line 3
        await this.sendCommand(3);                                  // Render
        await this.sendCommand(6, 4);                               // Flash red LED
      }
      
      // Build satellite data buffer
      const satBuffer = new Uint8Array(8192); // Satellite data area
      let offset = 0;
      
      // Sort satellites by name
      const sortedSats = [...satellites].sort((a, b) => a.name.localeCompare(b.name));
      
      for (let i = 0; i < sortedSats.length && i < CONFIG.LIMITS.MAX_SATELLITES; i++) {
        const sat = sortedSats[i];
        
        // Write satellite constant data (frequencies, CTCSS, etc.)
        // Catalogue number (6 bytes padded)
        const catNum = (sat.catalogueNumber || '').padEnd(6, ' ').substring(0, 6);
        for (let j = 0; j < 6; j++) {
          satBuffer[offset++] = catNum.charCodeAt(j);
        }
        
        // Name (8 bytes padded)
        const name = (sat.name || '').padEnd(8, ' ').substring(0, 8);
        for (let j = 0; j < 8; j++) {
          satBuffer[offset++] = name.charCodeAt(j);
        }
        
        // Frequencies as uint32 (in Hz)
        const writeUint32 = (val) => {
          const hz = Math.round((val || 0) * 1000000);
          satBuffer[offset++] = (hz >> 24) & 0xFF;
          satBuffer[offset++] = (hz >> 16) & 0xFF;
          satBuffer[offset++] = (hz >> 8) & 0xFF;
          satBuffer[offset++] = hz & 0xFF;
        };
        
        writeUint32(sat.rx1);
        writeUint32(sat.tx1);
        
        // CTCSS as uint16 (value * 10)
        const writeUint16 = (val) => {
          const ctcss = Math.round((val || 0) * 10);
          satBuffer[offset++] = (ctcss >> 8) & 0xFF;
          satBuffer[offset++] = ctcss & 0xFF;
        };
        
        writeUint16(sat.txCtcss);
        writeUint16(sat.armCtcss);
        
        writeUint32(sat.rx2);
        writeUint32(sat.tx2);
        writeUint32(sat.rx3);
        writeUint32(sat.tx3);
        
        // APRS config name (8 bytes padded)
        const aprs = (sat.aprsConfig || '').padEnd(8, ' ').substring(0, 8);
        for (let j = 0; j < 8; j++) {
          satBuffer[offset++] = aprs.charCodeAt(j);
        }
        
        // Write TLE data if available
        if (sat.tle && sat.tle.line1 && sat.tle.line2) {
          const compressedTLE1 = this.compressTLEText(sat.tle.line1);
          const compressedTLE2 = this.compressTLEText(sat.tle.line2);
          
          // Length of compressed TLE
          satBuffer[offset++] = compressedTLE1.length;
          satBuffer.set(compressedTLE1, offset);
          offset += compressedTLE1.length;
          
          satBuffer[offset++] = compressedTLE2.length;
          satBuffer.set(compressedTLE2, offset);
          offset += compressedTLE2.length;
        } else {
          satBuffer[offset++] = 0; // No TLE line 1
          satBuffer[offset++] = 0; // No TLE line 2
        }
        
        const progress = ((i + 1) / sortedSats.length) * 50; // First 50% is building data
        this.reportProgress(progress, `Preparing satellite ${i + 1}/${sortedSats.length}...`);
      }
      
      this.debugMessage(`Built satellite buffer: ${offset} bytes`);
      
      // Write the satellite data to radio
      // Use serial protocol for both STM32 and MK22 in CDC-ACM mode
      if (this.useSerialProtocol()) {
        // Serial mode: Satellite data goes to flash address 0x0 (custom data segment)
        await this.writeFlash(0, satBuffer.slice(0, offset), (progress) => {
          this.reportProgress(50 + (progress / 2), `Writing to radio: ${Math.round(progress)}%`);
          if (onProgress) onProgress(50 + (progress / 2));
        });
        
        // Close CPS mode
        await this.sendCommand(5);
      } else {
        // MK22 HID bootloader mode - use page-based protocol
        const writeAddress = 0x7B000;
        await this.writeCodeplugData(writeAddress, satBuffer.slice(0, offset), (progress) => {
          this.reportProgress(50 + (progress / 2), `Writing to radio: ${Math.round(progress)}%`);
          if (onProgress) onProgress(50 + (progress / 2));
        });
        
        // Send end write command
        await this.sendData(this.CMD_ENDW);
        await this.receiveData();
      }
      
      this.debugMessage('=== WRITE SATELLITE DATA COMPLETE ===');
      this.reportProgress(100, 'Satellite data written successfully');
      
    } catch (error) {
      this.debugMessage(`=== WRITE SATELLITE DATA FAILED: ${error.message} ===`);
      this.reportProgress(0, 'Satellite write failed');
      throw error;
    }
  }

  /**
   * Read theme data from radio
   * Reads custom data area and parses theme blocks (day and/or night)
   * Based on ThemeForm.cs READ_THEME action
   * 
   * Custom data format:
   * - Header: "OpenGD77" (8 bytes) + version (4 bytes) = 12 bytes
   * - Blocks: [type:1][reserved:3][size:4 little-endian][data:size]
   * - Theme types: 4 = Day theme, 5 = Night theme
   * - Theme data: 64 bytes (32 colors × 2 bytes RGB565)
   * 
   * For DM-1701 (radioType == 8):
   * - RGB565 colors need byte-swap (red/blue swap) for display compatibility
   * - Other STM32 radios (MD-9600, MD-UV380, etc.) use standard RGB565
   * 
   * @param {Function} onProgress - Progress callback
   * @returns {Object} Object with dayTheme and nightTheme properties (or null if not found)
   */
  async readTheme(onProgress) {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }


    this.debugMessage('=== READ THEME DATA START ===');
    this.debugMessage(`Radio type: ${this.radioType}`);

    this.reportProgress(0, 'Reading theme from radio...');
    
    try {
      await this.initProtocol();
      
      // Custom data area spans 0x1EE60 to 0x20000 in buffer (4512 bytes)
      // We read 4608 bytes (0x1200) to ensure we can parse all blocks
      const CUSTOM_DATA_SIZE = 0x1200;  // 4608 bytes
      const CUSTOM_DATA_HEADER_SIZE = 12; // "OpenGD77" (8) + version (4)
      const THEME_SIZE = 64;  // 32 colors × 2 bytes RGB565
      const THEME_DAY_TYPE = 4;
      const THEME_NIGHT_TYPE = 5;
      
      let customDataBuffer;
      
      // Use serial protocol for both STM32 and MK22 in CDC-ACM mode
      if (this.useSerialProtocol()) {
        // Serial mode: Read from appropriate flash address
        // STM32: Custom data is at 0x20000, MK22 serial: at 0x0
        const customDataAddr = this.radioType === CONFIG.RADIO_TYPES.STM32 
          ? CONFIG.PROTOCOL.STM32_FLASH_OFFSET // 0x20000
          : 0x0;  // MK22 custom data at flash address 0x0
        
        // Display status on radio screen
        await this.sendCommand(1);
        await this.sendCommand(2, 0, 0, 3, 1, 0, 'CPS');
        await this.sendCommand(2, 0, 16, 3, 1, 0, 'Reading');
        await this.sendCommand(2, 0, 32, 3, 1, 0, 'Theme');
        await this.sendCommand(3);
        await this.sendCommand(6, 3);  // Flash green LED
        
        // Small delay to ensure command response is fully processed before bulk read
        await this.delay(50);
        
        const DATA_MODE_READ_FLASH = CONFIG.PROTOCOL.DATA_MODE.READ_FLASH;
        customDataBuffer = await this.readFlashOrEEPROM(customDataAddr, CUSTOM_DATA_SIZE, DATA_MODE_READ_FLASH, (p) => {
          this.reportProgress(p * 0.8, `Reading theme: ${Math.round(p * 0.8)}%`);
          if (onProgress) onProgress(p * 0.8);
        });
        
        await this.sendCommand(5);  // Close CPS screen
        await this.sendCommand(7);  // Restore GPS NMEA mode
        
      } else {
        // MK22 HID bootloader mode - use page-based protocol
        const MK22_CUSTOM_DATA_ADDR = 0x0;
        
        customDataBuffer = await this.readCodeplugData(MK22_CUSTOM_DATA_ADDR, CUSTOM_DATA_SIZE, (p) => {
          this.reportProgress(p * 0.8, `Reading theme: ${Math.round(p * 0.8)}%`);
          if (onProgress) onProgress(p * 0.8);
        });
      }
      
      this.debugMessage(`Read ${customDataBuffer.length} bytes of custom data`);
      
      // Verify custom data header
      const headerStr = String.fromCharCode(...customDataBuffer.slice(0, 8));
      if (headerStr !== 'OpenGD77') {
        this.debugMessage(`Warning: Custom data header mismatch. Got: "${headerStr}"`);
        // Continue anyway - older firmware may have different format
      } else {
        this.debugMessage('Custom data header verified: OpenGD77');
      }
      
      // Parse custom data blocks to find theme data
      let offset = CUSTOM_DATA_HEADER_SIZE;  // Skip "OpenGD77" header + version
      let dayTheme = null;
      let nightTheme = null;
      
      while (offset < customDataBuffer.length - 8) {
        const blockType = customDataBuffer[offset];
        // Block size is stored as little-endian 4 bytes at offset+4
        const blockSize = customDataBuffer[offset + 4] | 
                         (customDataBuffer[offset + 5] << 8) | 
                         (customDataBuffer[offset + 6] << 16) | 
                         (customDataBuffer[offset + 7] << 24);
        
        this.debugMessage(`Block at offset ${offset}: type=${blockType}, size=${blockSize}`);
        
        // Check for end of blocks:
        // - uninitialised block type (0xFF)
        // - empty block type (0)
        // - zero or excessively large block size (> 64KB suggests corrupted data)
        if (blockType === 0xFF || blockType === 0 || blockSize === 0 || blockSize > 0x10000) {
          this.debugMessage('End of custom data blocks');
          break;
        }
        
        // Check if this is a theme block
        if ((blockType === THEME_DAY_TYPE || blockType === THEME_NIGHT_TYPE) && blockSize >= THEME_SIZE) {
          // Extract theme data (after 8-byte block header)
          const themeData = customDataBuffer.slice(offset + 8, offset + 8 + THEME_SIZE);
          
          // For DM-1701 (radioType == 8), convert RGB565 colors (byte swap red/blue)
          // From CPS: convertThemeColours565() only applied when radioType == 8
          // Other STM32 radios (MD-9600, MD-UV380, etc.) use standard RGB565
          let processedData = themeData;
          if (this.needsThemeColorSwap()) {
            processedData = this.convertThemeColorsRGB565(themeData);
          }
          
          if (blockType === THEME_DAY_TYPE) {
            dayTheme = processedData;
            this.debugMessage(`Found day theme at offset ${offset + 8}`);
          } else {
            nightTheme = processedData;
            this.debugMessage(`Found night theme at offset ${offset + 8}`);
          }
        }
        
        // Move to next block
        offset += 8 + blockSize;
      }
      
      this.debugMessage('=== READ THEME DATA COMPLETE ===');
      this.debugMessage(`Day theme: ${dayTheme ? 'Found' : 'Not found'}`);
      this.debugMessage(`Night theme: ${nightTheme ? 'Found' : 'Not found'}`);
      this.reportProgress(100, 'Theme read complete');
      
      return { dayTheme, nightTheme };
      
    } catch (error) {
      this.debugMessage(`=== READ THEME DATA FAILED: ${error.message} ===`);
      this.reportProgress(0, 'Theme read failed');
      throw error;
    }
  }

  /**
   * Write theme data to radio (standalone write without full codeplug)
   * Based on ThemeForm.cs WRITE_THEME action
   * 
   * This method reads the existing custom data, updates the theme block(s),
   * and writes back to the radio.
   * 
   * @param {Uint8Array} dayTheme - Day theme data (64 bytes) or null to leave unchanged
   * @param {Uint8Array} nightTheme - Night theme data (64 bytes) or null to leave unchanged
   * @param {Function} onProgress - Progress callback
   */
  async writeTheme(dayTheme, nightTheme, onProgress) {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }

    if (!dayTheme && !nightTheme) {
      throw new Error('At least one theme (day or night) must be provided');
    }

    this.debugMessage('=== WRITE THEME DATA START ===');
    this.debugMessage(`Radio type: ${this.radioType}`);
    this.debugMessage(`Day theme: ${dayTheme ? 'Provided' : 'Not provided'}`);
    this.debugMessage(`Night theme: ${nightTheme ? 'Provided' : 'Not provided'}`);

    this.reportProgress(0, 'Writing theme to radio...');
    
    try {
      await this.initProtocol();
      
      // Custom data constants
      const CUSTOM_DATA_SIZE = 0x1200;  // 4608 bytes
      const CUSTOM_DATA_HEADER_SIZE = 12; // "OpenGD77" (8) + version (4)
      const THEME_SIZE = 64;
      const THEME_DAY_TYPE = 4;
      const THEME_NIGHT_TYPE = 5;
      const UNINITIALISED_TYPE = 0xFF;
      
      let customDataBuffer;
      let customDataAddr;
      
      // Use serial protocol for both STM32 and MK22 in CDC-ACM mode
      if (this.useSerialProtocol()) {
        // Serial mode: Use appropriate flash address
        // STM32: 0x20000, MK22 serial: 0x0
        customDataAddr = this.radioType === CONFIG.RADIO_TYPES.STM32 
          ? CONFIG.PROTOCOL.STM32_FLASH_OFFSET // 0x20000
          : 0x0;  // MK22 custom data at flash address 0x0
        
        // Display status on radio screen
        await this.sendCommand(1);
        await this.sendCommand(2, 0, 0, 3, 1, 0, 'CPS');
        await this.sendCommand(2, 0, 16, 3, 1, 0, 'Reading');
        await this.sendCommand(2, 0, 32, 3, 1, 0, 'Theme');
        await this.sendCommand(3);
        await this.sendCommand(6, 3);
        
        // Small delay to ensure command response is fully processed before bulk read
        // This prevents leftover command responses from interfering with read data
        await this.delay(50);
        
        // First read existing custom data
        const DATA_MODE_READ_FLASH = CONFIG.PROTOCOL.DATA_MODE.READ_FLASH;
        customDataBuffer = await this.readFlashOrEEPROM(customDataAddr, CUSTOM_DATA_SIZE, DATA_MODE_READ_FLASH, (p) => {
          this.reportProgress(p * 0.3, `Reading existing data: ${Math.round(p * 0.3)}%`);
          if (onProgress) onProgress(p * 0.3);
        });
        
      } else {
        // MK22 HID bootloader mode
        customDataAddr = 0x0;
        customDataBuffer = await this.readCodeplugData(customDataAddr, CUSTOM_DATA_SIZE, (p) => {
          this.reportProgress(p * 0.3, `Reading existing data: ${Math.round(p * 0.3)}%`);
          if (onProgress) onProgress(p * 0.3);
        });
      }
      
      // Convert to writable buffer
      const writeBuffer = new Uint8Array(customDataBuffer);
      
      // Verify custom data header
      const headerStr = String.fromCharCode(...writeBuffer.slice(0, 8));
      if (headerStr !== 'OpenGD77') {
        // Initialize header if not present
        this.debugMessage('Initializing custom data header');
        const header = new TextEncoder().encode('OpenGD77');
        writeBuffer.set(header, 0);
        writeBuffer[8] = 0; writeBuffer[9] = 0; writeBuffer[10] = 0; writeBuffer[11] = 0; // Version
      }
      
      // Helper to find or create theme block
      const updateThemeBlock = (themeType, themeData) => {
        if (!themeData) return;
        
        // Convert theme data for DM-1701 only (RGB565 byte swap)
        // Other STM32 radios (MD-9600, MD-UV380, etc.) use standard RGB565
        let processedData = themeData;
        if (this.needsThemeColorSwap()) {
          processedData = this.convertThemeColorsRGB565(themeData);
        }
        
        let offset = CUSTOM_DATA_HEADER_SIZE;
        let foundBlock = false;
        let uninitOffset = -1;
        
        // Search for existing theme block or uninitialised space
        while (offset < writeBuffer.length - 8) {
          const blockType = writeBuffer[offset];
          const blockSize = writeBuffer[offset + 4] | 
                           (writeBuffer[offset + 5] << 8) | 
                           (writeBuffer[offset + 6] << 16) | 
                           (writeBuffer[offset + 7] << 24);
          
          if (blockType === themeType && blockSize >= THEME_SIZE) {
            // Found existing theme block - update it
            writeBuffer.set(processedData, offset + 8);
            foundBlock = true;
            this.debugMessage(`Updated existing theme block type ${themeType} at offset ${offset}`);
            break;
          }
          
          // Track first uninitialised block that's large enough
          if (blockType === UNINITIALISED_TYPE && uninitOffset === -1) {
            if (offset + 8 + THEME_SIZE <= writeBuffer.length) {
              uninitOffset = offset;
            }
          }
          
          // End of blocks check
          if (blockType === UNINITIALISED_TYPE || blockType === 0 || blockSize === 0 || blockSize > 0x10000) {
            break;
          }
          
          offset += 8 + blockSize;
        }
        
        // Create new block if not found
        if (!foundBlock) {
          const targetOffset = uninitOffset >= 0 ? uninitOffset : offset;
          
          if (targetOffset + 8 + THEME_SIZE > writeBuffer.length) {
            throw new Error('No space for theme in custom data area');
          }
          
          // Write block header
          writeBuffer[targetOffset] = themeType;
          writeBuffer[targetOffset + 1] = 0;
          writeBuffer[targetOffset + 2] = 0;
          writeBuffer[targetOffset + 3] = 0;
          // Size (little-endian)
          writeBuffer[targetOffset + 4] = THEME_SIZE & 0xFF;
          writeBuffer[targetOffset + 5] = (THEME_SIZE >> 8) & 0xFF;
          writeBuffer[targetOffset + 6] = 0;
          writeBuffer[targetOffset + 7] = 0;
          // Theme data
          writeBuffer.set(processedData, targetOffset + 8);
          
          this.debugMessage(`Created new theme block type ${themeType} at offset ${targetOffset}`);
        }
      };
      
      // Update theme blocks
      if (dayTheme) updateThemeBlock(THEME_DAY_TYPE, dayTheme);
      if (nightTheme) updateThemeBlock(THEME_NIGHT_TYPE, nightTheme);
      
      this.reportProgress(40, 'Writing theme to radio...');
      
      // Write updated custom data back to radio with retry logic
      const maxWriteRetries = 3;
      let writeAttempt = 0;
      let writeSuccess = false;
      
      while (writeAttempt < maxWriteRetries && !writeSuccess) {
        writeAttempt++;
        try {
          if (this.useSerialProtocol()) {
            await this.sendCommand(1);
            await this.sendCommand(2, 0, 0, 3, 1, 0, 'CPS');
            await this.sendCommand(2, 0, 16, 3, 1, 0, 'Writing');
            await this.sendCommand(2, 0, 32, 3, 1, 0, 'Theme');
            await this.sendCommand(3);
            await this.sendCommand(6, 4);  // Flash red LED for write
            
            // Delay to ensure command response is fully processed before bulk write
            await this.delay(100);
            
            this.dataSector = -1;  // Reset sector tracking before write
            
            await this.writeFlash(customDataAddr, writeBuffer, (p) => {
              this.reportProgress(40 + (p * 0.55), `Writing theme: ${Math.round(40 + (p * 0.55))}%`);
              if (onProgress) onProgress(40 + (p * 0.55));
            });
            
            // Finalize and close session
            await this.sendCommand(6, 3);  // Flash green LED (write complete)
            await this.sendCommand(6, 1);  // Reboot radio
            
          } else {
            // MK22 HID bootloader mode
            await this.writeCodeplugData(customDataAddr, writeBuffer, (p) => {
              this.reportProgress(40 + (p * 0.55), `Writing theme: ${Math.round(40 + (p * 0.55))}%`);
              if (onProgress) onProgress(40 + (p * 0.55));
            });
          }
          writeSuccess = true;
        } catch (writeError) {
          this.debugMessage(`Theme write attempt ${writeAttempt}/${maxWriteRetries} failed: ${writeError.message}`);
          if (writeAttempt >= maxWriteRetries) throw writeError;
          // Wait before retry and re-initialize protocol
          await this.delay(500);
          try { await this.initProtocol(); } catch (e) { this.debugMessage(`Protocol re-init failed: ${e.message}`); }
        }
      }
      
      this.debugMessage('=== WRITE THEME DATA COMPLETE ===');
      this.reportProgress(100, 'Theme written successfully');
      
    } catch (error) {
      this.debugMessage(`=== WRITE THEME DATA FAILED: ${error.message} ===`);
      this.reportProgress(0, 'Theme write failed');
      throw error;
    }
  }

  /**
   * Write boot image to radio (standalone write without full codeplug)
   * Based on custom data block structure used by writeTheme
   * 
   * Boot image format: 1024 bytes (128x64 pixels, 1-bit, 8 stripes of 128 bytes)
   * Custom data block type: BOOT_IMAGE = 1
   * 
   * @param {Uint8Array} bootImageData - Boot image data (1024 bytes)
   * @param {Function} onProgress - Progress callback
   */
  async writeBootImage(bootImageData, onProgress) {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }

    if (!bootImageData || bootImageData.length !== 1024) {
      throw new Error('Boot image must be exactly 1024 bytes');
    }

    
    this.debugMessage('=== WRITE BOOT IMAGE START ===');
    
    this.debugMessage(`Radio type: ${this.radioType}`);
    this.debugMessage(`Boot image size: ${bootImageData.length} bytes`);

    this.reportProgress(0, 'Writing boot image to radio...');
    
    try {
      await this.initProtocol();
      
      // Custom data constants
      const CUSTOM_DATA_SIZE = 0x1200;  // 4608 bytes
      const CUSTOM_DATA_HEADER_SIZE = 12; // "OpenGD77" (8) + version (4)
      const BOOT_IMAGE_SIZE = 1024;
      const BOOT_IMAGE_TYPE = 1;  // CUSTOM_DATA_TYPE.BOOT_IMAGE
      const UNINITIALISED_TYPE = 0xFF;
      
      let customDataBuffer;
      let customDataAddr;
      
      // Use serial protocol for both STM32 and MK22 in CDC-ACM mode
      if (this.useSerialProtocol()) {
        // Serial mode: Use appropriate flash address
        // STM32: 0x20000, MK22 serial: 0x0
        customDataAddr = this.radioType === CONFIG.RADIO_TYPES.STM32 
          ? CONFIG.PROTOCOL.STM32_FLASH_OFFSET // 0x20000
          : 0x0;  // MK22 custom data at flash address 0x0
        
        // Display status on radio screen
        await this.sendCommand(1);
        await this.sendCommand(2, 0, 0, 3, 1, 0, 'CPS');
        await this.sendCommand(2, 0, 16, 3, 1, 0, 'Reading');
        await this.sendCommand(2, 0, 32, 3, 1, 0, 'Boot Image');
        await this.sendCommand(3);
        await this.sendCommand(6, 3);
        
        // Small delay to ensure command response is fully processed before bulk read
        // This prevents leftover command responses from interfering with read data
        await this.delay(50);
        
        // First read existing custom data
        const DATA_MODE_READ_FLASH = CONFIG.PROTOCOL.DATA_MODE.READ_FLASH;
        customDataBuffer = await this.readFlashOrEEPROM(customDataAddr, CUSTOM_DATA_SIZE, DATA_MODE_READ_FLASH, (p) => {
          this.reportProgress(p * 0.3, `Reading existing data: ${Math.round(p * 0.3)}%`);
          if (onProgress) onProgress(p * 0.3);
        });
        
      } else {
        // MK22 HID bootloader mode
        customDataAddr = 0x0;
        customDataBuffer = await this.readCodeplugData(customDataAddr, CUSTOM_DATA_SIZE, (p) => {
          this.reportProgress(p * 0.3, `Reading existing data: ${Math.round(p * 0.3)}%`);
          if (onProgress) onProgress(p * 0.3);
        });
      }
      
      // Convert to writable buffer
      const writeBuffer = new Uint8Array(customDataBuffer);
      
      // Verify custom data header
      const headerStr = String.fromCharCode(...writeBuffer.slice(0, 8));
      if (headerStr !== 'OpenGD77') {
        // Initialize header if not present
        this.debugMessage('Initializing custom data header');
        const header = new TextEncoder().encode('OpenGD77');
        writeBuffer.set(header, 0);
        writeBuffer[8] = 0; writeBuffer[9] = 0; writeBuffer[10] = 0; writeBuffer[11] = 0; // Version
      }
      
      // Find or create boot image block
      let offset = CUSTOM_DATA_HEADER_SIZE;
      let foundBlock = false;
      let uninitOffset = -1;
      
      // Search for existing boot image block or uninitialised space
      while (offset < writeBuffer.length - 8) {
        const blockType = writeBuffer[offset];
        const blockSize = writeBuffer[offset + 4] | 
                         (writeBuffer[offset + 5] << 8) | 
                         (writeBuffer[offset + 6] << 16) | 
                         (writeBuffer[offset + 7] << 24);
        
        if (blockType === BOOT_IMAGE_TYPE && blockSize >= BOOT_IMAGE_SIZE) {
          // Found existing boot image block - update it
          writeBuffer.set(bootImageData, offset + 8);
          foundBlock = true;
          this.debugMessage(`Updated existing boot image block at offset ${offset}`);
          break;
        }
        
        // Track first uninitialised block that's large enough
        if (blockType === UNINITIALISED_TYPE && uninitOffset === -1) {
          if (offset + 8 + BOOT_IMAGE_SIZE <= writeBuffer.length) {
            uninitOffset = offset;
          }
        }
        
        // End of blocks check
        if (blockType === UNINITIALISED_TYPE || blockType === 0 || blockSize === 0 || blockSize > 0x10000) {
          break;
        }
        
        offset += 8 + blockSize;
      }
      
      // Create new block if not found
      if (!foundBlock) {
        const targetOffset = uninitOffset >= 0 ? uninitOffset : offset;
        
        if (targetOffset + 8 + BOOT_IMAGE_SIZE > writeBuffer.length) {
          throw new Error('No space for boot image in custom data area');
        }
        
        // Write block header
        writeBuffer[targetOffset] = BOOT_IMAGE_TYPE;
        writeBuffer[targetOffset + 1] = 0;
        writeBuffer[targetOffset + 2] = 0;
        writeBuffer[targetOffset + 3] = 0;
        // Size (little-endian)
        writeBuffer[targetOffset + 4] = BOOT_IMAGE_SIZE & 0xFF;
        writeBuffer[targetOffset + 5] = (BOOT_IMAGE_SIZE >> 8) & 0xFF;
        writeBuffer[targetOffset + 6] = 0;
        writeBuffer[targetOffset + 7] = 0;
        // Boot image data
        writeBuffer.set(bootImageData, targetOffset + 8);
        
        this.debugMessage(`Created new boot image block at offset ${targetOffset}`);
      }
      
      this.reportProgress(40, 'Writing boot image to radio...');
      
      // Write updated custom data back to radio
      if (this.useSerialProtocol()) {
        await this.sendCommand(1);
        await this.sendCommand(2, 0, 0, 3, 1, 0, 'CPS');
        await this.sendCommand(2, 0, 16, 3, 1, 0, 'Writing');
        await this.sendCommand(2, 0, 32, 3, 1, 0, 'Boot Image');
        await this.sendCommand(3);
        await this.sendCommand(6, 4);  // Flash red LED for write
        
        // Small delay to ensure command response is fully processed before bulk write
        // This prevents leftover command responses from interfering with write data
        await this.delay(50);
        
        await this.writeFlash(customDataAddr, writeBuffer, (p) => {
          this.reportProgress(40 + (p * 0.55), `Writing boot image: ${Math.round(40 + (p * 0.55))}%`);
          if (onProgress) onProgress(40 + (p * 0.55));
        });
        
        // Finalize and close session
        await this.sendCommand(6, 3);  // Flash green LED (write complete)
        await this.sendCommand(6, 1);  // Reboot radio
        
      } else {
        // MK22 HID bootloader mode
        await this.writeCodeplugData(customDataAddr, writeBuffer, (p) => {
          this.reportProgress(40 + (p * 0.55), `Writing boot image: ${Math.round(40 + (p * 0.55))}%`);
          if (onProgress) onProgress(40 + (p * 0.55));
        });
      }
      
      this.debugMessage('=== WRITE BOOT IMAGE COMPLETE ===');
      this.reportProgress(100, 'Boot image written successfully');
      
    } catch (error) {
      this.debugMessage(`=== WRITE BOOT IMAGE FAILED: ${error.message} ===`);
      this.reportProgress(0, 'Boot image write failed');
      throw error;
    }
  }

  /**
   * Convert theme colors between CPS and radio format (RGB565 byte swap)
   * For STM32 radios, red and blue components need to be swapped
   * 
   * From CPS OpenGD77Form.cs convertThemeColours565():
   * RGB565 format: RRRRRGGGGGGBBBBB
   * Swap: num5 = ((num4 & 0xF800) >> 11) | (num4 & 0x7E0) | ((num4 & 0x1F) << 11)
   * This swaps R (bits 15-11) and B (bits 4-0), keeping G (bits 10-5) in place
   * 
   * @param {Uint8Array} themeData - 64 bytes of theme data
   * @returns {Uint8Array} Converted theme data
   */
  convertThemeColorsRGB565(themeData) {
    const converted = new Uint8Array(themeData.length);
    
    for (let i = 0; i < themeData.length; i += 2) {
      // Read RGB565 value (big-endian in GTM file)
      const rgb565 = (themeData[i] << 8) | themeData[i + 1];
      
      // Extract components
      const r5 = (rgb565 >> 11) & 0x1F;  // Red: bits 15-11
      const g6 = (rgb565 >> 5) & 0x3F;   // Green: bits 10-5
      const b5 = rgb565 & 0x1F;          // Blue: bits 4-0
      
      // Swap R and B (for STM32 display compatibility)
      const swapped = (b5 << 11) | (g6 << 5) | r5;
      
      // Write back (big-endian)
      converted[i] = (swapped >> 8) & 0xFF;
      converted[i + 1] = swapped & 0xFF;
    }
    
    return converted;
  }

  /**
   * Check if the current radio model requires RGB565 color swap for themes
   * 
   * Based on the original CPS code, only DM-1701 (radioType == 8) needs
   * the red/blue byte swap in RGB565 theme colors. Other STM32 radios
   * (MD-9600, MD-UV380, MD-380, MD-2017, etc.) use standard RGB565.
   * 
   * @returns {boolean} True if theme colors need R/B swap
   */
  needsThemeColorSwap() {
    // Only DM-1701 (radioType == 8) needs color swap
    // See OpenGD77Form.cs convertThemeColours565() which checks radioType == 8
    if (this.radioInfo && this.radioInfo.radioType === 8) {
      return true;
    }
    return false;
  }

  /**
   * Write data to codeplug area (helper for MK22)
   * Uses the correct protocol based on connection mode:
   * - HID mode: Uses page-based CWB protocol
   * - CDC-ACM serial mode: Uses writeFlash
   */
  async writeCodeplugData(startAddress, data, onProgress) {
    // In CDC-ACM serial mode, use the serial protocol
    if (!this.isHIDMode) {
      // Use SPI Flash write for custom data areas
      return await this.writeFlash(startAddress, data, onProgress);
    }
    
    // HID bootloader mode: Use page-based CWB protocol
    const blockSize = CONFIG.PROTOCOL.BLOCK_SIZE;
    const bankSize = CONFIG.PROTOCOL.BANK_SIZE;
    const numBlocks = Math.ceil(data.length / blockSize);
    let currentPage = -1;
    
    for (let block = 0; block < numBlocks; block++) {
      const address = startAddress + (block * blockSize);
      
      const page = Math.floor(address / bankSize);
      if (page !== currentPage) {
        currentPage = page;
        const pageAddr = page * bankSize;
        
        const cwbCmd = new Uint8Array([
          0x43, 0x57, 0x42, 0x04,
          (pageAddr >> 24) & 0xFF,
          (pageAddr >> 16) & 0xFF,
          (pageAddr >> 8) & 0xFF,
          pageAddr & 0xFF
        ]);
        
        await this.sendData(cwbCmd);
        const response = await this.receiveData();
        
        if (response[0] !== this.CMD_ACK) {
          throw new Error('Page switch failed');
        }
      }
      
      const addr16 = address & 0xFFFF;
      const writeCmd = new Uint8Array(4 + blockSize);
      writeCmd[0] = 0x57;
      writeCmd[1] = (addr16 >> 8) & 0xFF;
      writeCmd[2] = addr16 & 0xFF;
      writeCmd[3] = blockSize;
      
      const blockData = data.slice(block * blockSize, (block + 1) * blockSize);
      writeCmd.set(blockData, 4);
      
      // Pad if needed
      if (blockData.length < blockSize) {
        for (let i = blockData.length; i < blockSize; i++) {
          writeCmd[4 + i] = 0xFF;
        }
      }
      
      await this.sendData(writeCmd);
      const response = await this.receiveData();
      
      if (response[0] !== this.CMD_ACK) {
        throw new Error('Write block failed');
      }
      
      const progress = ((block + 1) / numBlocks) * 100;
      if (onProgress) onProgress(progress);
    }
  }

  /**
   * Normalize MK22 radio model name to canonical form
   * Handles variations like "OpenRD5R", "OpenGD77", "OpenGD77S", "OpenDM1801"
   * and maps them to the canonical names used for encryption keys and bootloader config.
   * 
   * @param {string} model - Input model name (e.g., "OpenRD5R", "RD-5R", "GD77")
   * @returns {string} Canonical model name ('GD-77', 'GD-77S', 'DM-1801', 'RD-5R')
   */
  normalizeMK22Model(model) {
    if (!model) return model;
    
    // If already a valid canonical model name, return as-is
    const validModels = ['GD-77', 'GD-77S', 'DM-1801', 'RD-5R'];
    if (validModels.includes(model)) {
      return model;
    }
    
    // Normalize to uppercase and remove hyphens/spaces for comparison (consistent with STM32 function)
    const upper = model.toUpperCase().replace(/-/g, '').replace(/ /g, '');
    
    // Map variations to canonical model names
    // Order matters - check more specific patterns first (e.g., GD77S before GD77)
    // Note: Uses substring matching which handles common prefixes like "Open" and "TYT"
    
    // GD-77S variants: OpenGD77S, GD77S, GD-77S, OPENGD77S
    if (upper.includes('GD77S')) {
      return 'GD-77S';
    }
    
    // GD-77 variants: OpenGD77, GD77, GD-77, OPENGD77
    if (upper.includes('GD77')) {
      return 'GD-77';
    }
    
    // DM-1801 variants: OpenDM1801, DM1801, DM-1801, OPENDM1801, BF-1801, BF1801
    if (upper.includes('DM1801') || upper.includes('BF1801')) {
      return 'DM-1801';
    }
    
    // RD-5R variants: OpenRD5R, RD5R, RD-5R, OPENRD5R, BF-5R, BF5R
    if (upper.includes('RD5R') || upper.includes('BF5R')) {
      return 'RD-5R';
    }
    
    // No match found, return original (will fail validation with helpful message)
    return model;
  }

  /**
   * Normalize STM32 radio model/cipher type to canonical form
   * Handles variations like "MD-UV380", "MD-9600", "DM-1701", "RT-84", "RT-3S"
   * and maps them to the canonical cipher types.
   * 
   * @param {string} model - Input model name (e.g., "MD-UV380", "MD9600", "TYT MD-UV380")
   * @returns {string} Canonical cipher type ('MD9600', 'MDUV380', 'MD2017', 'DM1701')
   */
  normalizeSTM32Model(model) {
    if (!model) return model;
    
    // If already a valid canonical type, return as-is
    const validTypes = ['MD9600', 'MDUV380', 'MD2017', 'DM1701'];
    if (validTypes.includes(model)) {
      return model;
    }
    
    // Normalize to uppercase and remove hyphens/spaces for comparison
    const upper = model.toUpperCase().replace(/-/g, '').replace(/ /g, '');
    
    // Map variations to canonical cipher types
    // Use specific patterns to avoid false positives
    
    // MD9600 variants: MD-9600, TYT MD-9600
    if (upper.includes('MD9600')) {
      return 'MD9600';
    }
    
    // DM1701 variants: DM-1701, RT-84, RT84, RT-3S, RT3S, Baofeng DM-1701
    // DM1701 and RT-84/RT-3S share the same cipher
    if (upper.includes('DM1701') || upper.includes('RT84') || upper.includes('RT3S')) {
      return 'DM1701';
    }
    
    // MD2017 variants: MD-2017
    if (upper.includes('MD2017')) {
      return 'MD2017';
    }
    
    // MDUV380 variants: MD-UV380, MD-380, UV380, TYT MD-UV380, MD-UV390
    // This is the most common STM32 type
    if (upper.includes('MDUV380') || upper.includes('UV380') || upper.includes('MD380') || 
        upper.includes('UV390') || upper.includes('MDUV390')) {
      return 'MDUV380';
    }
    
    // No match found, return original (will fail validation with helpful message)
    return model;
  }

  
  /**
   * Create checksum data packet for MK22 firmware upload
   * Based on createChecksumData() from gd77-firmware-loader.py
   */
  createChecksumData(buf, startAddress, endAddress) {
    // Checksum data: 0x45 'E', 0x4E 'N', 0x44 'D', 0xFF, then 4-byte LE checksum
    const checksumData = new Uint8Array(8);
    checksumData[0] = 0x45; // 'E'
    checksumData[1] = 0x4E; // 'N'
    checksumData[2] = 0x44; // 'D'
    checksumData[3] = 0xFF;
    
    let cs = 0;
    for (let i = startAddress; i < endAddress; i++) {
      cs = (cs + buf[i]) >>> 0; // Unsigned addition
    }
    
    checksumData[4] = cs & 0xFF;
    checksumData[5] = (cs >> 8) & 0xFF;
    checksumData[6] = (cs >> 16) & 0xFF;
    checksumData[7] = (cs >> 24) & 0xFF;
    
    return checksumData;
  }

  /**
   * Read calibration data from radio
   * Calibration data contains factory settings, power levels, etc.
   * Based on calibrationRead case in CodeplugComms.cs
   */
  async readCalibration(onProgress) {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }

    
    this.debugMessage('=== READ CALIBRATION DATA START ===');
    
    this.debugMessage(`Radio type: ${this.radioType}`);
    this.debugMessage(`HID mode: ${this.isHIDMode}`);

    this.reportProgress(0, 'Reading calibration data...');
    
    try {
      await this.initProtocol();
      
      // Use serial protocol for both STM32 and MK22 in CDC-ACM mode
      if (this.useSerialProtocol()) {
        // Determine calibration address based on radio type
        // STM32: Calibration in EEPROM at 0x10000
        // MK22 serial: Calibration in EEPROM at different address
        const calibrationAddr = this.radioType === CONFIG.RADIO_TYPES.STM32
          ? CONFIG.PROTOCOL.STM32_CALIBRATION_START  // 0x10000
          : CONFIG.PROTOCOL.CALIBRATION_START;  // MK22 calibration address
        
        const calibrationSize = this.radioType === CONFIG.RADIO_TYPES.STM32
          ? CONFIG.PROTOCOL.STM32_CALIBRATION_SIZE  // 512 bytes
          : CONFIG.PROTOCOL.CALIBRATION_SIZE;  // 4096 bytes
        
        // Display status on radio screen
        await this.sendCommand(1);
        await this.sendCommand(2, 0, 0, 3, 1, 0, 'CPS');
        await this.sendCommand(2, 0, 16, 3, 1, 0, 'Reading');
        await this.sendCommand(2, 0, 32, 3, 1, 0, 'Calibration');
        await this.sendCommand(3);
        await this.sendCommand(6, 3);
        
        // Small delay to ensure command response is fully processed before bulk read
        await this.delay(50);
        
        const DATA_MODE_READ_EEPROM = CONFIG.PROTOCOL.DATA_MODE.READ_EEPROM;
        const calibData = await this.readFlashOrEEPROM(calibrationAddr, calibrationSize, DATA_MODE_READ_EEPROM, onProgress);
        
        await this.sendCommand(5);
        
        this.debugMessage('=== READ CALIBRATION DATA COMPLETE ===');
        this.reportProgress(100, 'Calibration data read complete');
        return calibData;
        
      } else {
        // MK22 HID bootloader mode: Use raw read commands
        const CALIBRATION_START = CONFIG.PROTOCOL.CALIBRATION_START;
        const CALIBRATION_SIZE = CONFIG.PROTOCOL.CALIBRATION_SIZE;
        const blockSize = CONFIG.PROTOCOL.BLOCK_SIZE;
        const numBlocks = Math.ceil(CALIBRATION_SIZE / blockSize);
        const buffer = new Uint8Array(CALIBRATION_SIZE);
        
        for (let block = 0; block < numBlocks; block++) {
          const address = CALIBRATION_START + (block * blockSize);
          
          const readCmd = new Uint8Array([
            0x52,
            (address >> 16) & 0xFF,
            (address >> 8) & 0xFF,
            address & 0xFF,
            blockSize
          ]);
          
          await this.sendData(readCmd);
          const response = await this.receiveData();
          
          buffer.set(response.slice(4, 4 + blockSize), block * blockSize);
          
          const progress = ((block + 1) / numBlocks) * 100;
          if (onProgress) onProgress(progress);
        }
        
        await this.sendData(this.CMD_ENDR);
        await this.receiveData();
        
        this.debugMessage('=== READ CALIBRATION DATA COMPLETE ===');
        this.reportProgress(100, 'Calibration data read complete');
        return buffer;
      }
      
    } catch (error) {
      this.debugMessage(`=== READ CALIBRATION DATA FAILED: ${error.message} ===`);
      this.reportProgress(0, 'Calibration read failed');
      throw error;
    }
  }

  /**
   * Write calibration data to radio
   * WARNING: Incorrect calibration data can damage your radio
   */
  async writeCalibration(data, onProgress) {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }

    
    this.debugMessage('=== WRITE CALIBRATION DATA START ===');
    
    this.debugMessage(`Radio type: ${this.radioType}`);
    this.debugMessage(`HID mode: ${this.isHIDMode}`);

    this.reportProgress(0, 'Writing calibration data...');
    
    try {
      await this.initProtocol();
      
      // Use serial protocol for both STM32 and MK22 in CDC-ACM mode
      if (this.useSerialProtocol()) {
        // Determine calibration address based on radio type
        const calibrationAddr = this.radioType === CONFIG.RADIO_TYPES.STM32
          ? CONFIG.PROTOCOL.STM32_CALIBRATION_START  // 0x10000
          : CONFIG.PROTOCOL.CALIBRATION_START;  // MK22 calibration address
        
        await this.sendCommand(1);
        await this.sendCommand(2, 0, 0, 3, 1, 0, 'CPS');
        await this.sendCommand(2, 0, 16, 3, 1, 0, 'Writing');
        await this.sendCommand(2, 0, 32, 3, 1, 0, 'Calibration');
        await this.sendCommand(3);
        await this.sendCommand(6, 4);
        
        await this.writeEEPROM(calibrationAddr, data, onProgress);
        
        await this.sendCommand(6, 0);
        await this.sendCommand(5);
        
        this.debugMessage('=== WRITE CALIBRATION DATA COMPLETE ===');
        this.reportProgress(100, 'Calibration data write complete');
        
      } else {
        // MK22 HID bootloader mode: Write to calibration memory location
        const CALIBRATION_START = CONFIG.PROTOCOL.CALIBRATION_START;
        const blockSize = CONFIG.PROTOCOL.BLOCK_SIZE;
        const numBlocks = Math.ceil(data.length / blockSize);
        
        for (let block = 0; block < numBlocks; block++) {
          const address = CALIBRATION_START + (block * blockSize);
          
          const writeCmd = new Uint8Array(5 + blockSize);
          writeCmd[0] = 0x57; // 'W'
          writeCmd[1] = (address >> 16) & 0xFF;
          writeCmd[2] = (address >> 8) & 0xFF;
          writeCmd[3] = address & 0xFF;
          writeCmd[4] = blockSize;
          writeCmd.set(data.slice(block * blockSize, (block + 1) * blockSize), 5);
          
          await this.sendData(writeCmd);
          const response = await this.receiveData();
          
          if (response[0] !== this.CMD_ACK) {
            throw new Error('Calibration write failed');
          }
          
          const progress = ((block + 1) / numBlocks) * 100;
          if (onProgress) onProgress(progress);
        }
        
        await this.sendData(this.CMD_ENDW);
        await this.receiveData();
        
        this.debugMessage('=== WRITE CALIBRATION DATA COMPLETE ===');
        this.reportProgress(100, 'Calibration data write complete');
      }
      
    } catch (error) {
      this.debugMessage(`=== WRITE CALIBRATION DATA FAILED: ${error.message} ===`);
      this.reportProgress(0, 'Calibration write failed');
      throw error;
    }
  }

  /**
   * Read secure registers from radio
   * Based on readSecureRegisters case in CodeplugComms.cs
   */
  async readSecureRegisters(onProgress) {
    if (!this.connected) {
      throw new Error('Not connected to radio');
    }

    this.debugMessage('=== READ SECURE REGISTERS START ===');
    this.debugMessage(`Radio type: ${this.radioType}`);
    this.debugMessage(`HID mode: ${this.isHIDMode}`);

    this.reportProgress(0, 'Reading secure registers...');
    
    try {
      await this.initProtocol();
      
      const SECURE_REGISTERS_SIZE = CONFIG.PROTOCOL.SECURE_REGISTERS_SIZE;
      
      // Use serial protocol for both STM32 and MK22 in CDC-ACM mode
      if (this.useSerialProtocol()) {
        const DATA_MODE_READ_SECURE_REGISTERS = CONFIG.PROTOCOL.DATA_MODE.READ_SECURE_REGISTERS;
        
        await this.sendCommand(1);
        await this.sendCommand(2, 0, 0, 3, 1, 0, 'CPS');
        await this.sendCommand(2, 0, 16, 3, 1, 0, 'Reading');
        await this.sendCommand(2, 0, 32, 3, 1, 0, 'Secure Regs');
        await this.sendCommand(3);
        
        const secureData = await this.readFlashOrEEPROM(0, SECURE_REGISTERS_SIZE, DATA_MODE_READ_SECURE_REGISTERS, onProgress);
        
        await this.sendCommand(5);
        
        this.debugMessage('=== READ SECURE REGISTERS COMPLETE ===');
        this.reportProgress(100, 'Secure registers read complete');
        return secureData;
        
      } else {
        // MK22 HID bootloader mode: Read secure registers using special command
        const buffer = new Uint8Array(SECURE_REGISTERS_SIZE);
        const readCmd = new Uint8Array([0x53, 0x45, 0x43, 0x52]); // "SECR"
        await this.sendData(readCmd);
        const response = await this.receiveData();
        
        buffer.set(response.slice(0, SECURE_REGISTERS_SIZE));
        
        this.debugMessage('=== READ SECURE REGISTERS COMPLETE ===');
        this.reportProgress(100, 'Secure registers read complete');
        return buffer;
      }
      
    } catch (error) {
      this.debugMessage(`=== READ SECURE REGISTERS FAILED: ${error.message} ===`);
      this.reportProgress(0, 'Secure registers read failed');
      throw error;
    }
  }

  /**
   * Get detected radio model string for firmware selection
   * Returns model string like 'GD-77', 'DM-1801', 'MD9600', etc.
   */
  getRadioModel() {
    if (this.radioInfo) {
      // Use radioTypeName from readRadioInfo() if available
      if (this.radioInfo.radioTypeName && !this.radioInfo.radioTypeName.startsWith('Unknown')) {
        return this.radioInfo.radioTypeName;
      }
      
      // Fallback: Try to determine model from frequency bands (if available)
      const minFreqVHF = this.radioInfo.minFreqVHF || 0;
      const maxFreqVHF = this.radioInfo.maxFreqVHF || 0;
      const minFreqUHF = this.radioInfo.minFreqUHF || 0;
      const maxFreqUHF = this.radioInfo.maxFreqUHF || 0;
      
      if (this.radioType === CONFIG.RADIO_TYPES.STM32) {
        // STM32 radios: MD9600, MD-UV380, etc.
        if (maxFreqVHF === 0 && minFreqUHF > 0) {
          return 'MD9600'; // UHF only is typically MD9600
        }
        return 'MDUV380'; // Dual band assumed to be UV380 series
      } else {
        // MK22 radios: GD-77, DM-1801, RD-5R
        if (minFreqVHF > 0 && minFreqUHF > 0) {
          return 'GD-77'; // Dual band
        }
        return 'RD-5R'; // Default to RD-5R
      }
    }
    
    return this.radioType === CONFIG.RADIO_TYPES.STM32 ? 'MD9600' : 'GD-77';
  }

  /**
   * Check if we should use serial protocol (CDC-ACM) instead of HID protocol.
   * Returns true when either:
   * - Radio is STM32 (always uses serial protocol)
   * - Radio is MK22 in CDC-ACM serial mode (isHIDMode is false)
   * 
   * This method relies on instance properties:
   * - this.radioType: The detected radio type (MK22 or STM32)
   * - this.isHIDMode: Whether the radio is connected via HID bootloader interface
   * 
   * @returns {boolean} True if serial protocol should be used (STM32 or MK22 in CDC-ACM mode)
   */
  useSerialProtocol() {
    return this.radioType === CONFIG.RADIO_TYPES.STM32 || !this.isHIDMode;
  }

  /**
   * Check if we should use HID bootloader protocol (page-based CWB).
   * Returns true only when radio is MK22 AND in HID bootloader mode.
   * 
   * This method relies on instance properties:
   * - this.radioType: The detected radio type (MK22 or STM32)
   * - this.isHIDMode: Whether the radio is connected via HID bootloader interface
   * 
   * @returns {boolean} True if HID bootloader protocol should be used (MK22 in HID mode only)
   */
  useHIDProtocol() {
    return this.radioType === CONFIG.RADIO_TYPES.MK22 && this.isHIDMode;
  }

  /**
   * Delay helper
   */
  delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

// Export singleton instance
window.radioSerial= new OpenGD77Serial();
