//! Mission commands newer than the MAVLink library.
//!
//! The library refuses a whole MISSION_ITEM_INT whose command it doesn't know,
//! so one new command (ArduPilot 4.8's fence circle around home, 5005) made the
//! whole list unreadable. Here such an item is carried inside a normal
//! MISSION_ITEM_INT: the command becomes one of four user commands, and the
//! real number goes into the upper bits of `current` and `autocontinue`, which
//! on the wire are only ever 0 or 1. The frame on the link, and in the
//! telemetry log, always has the real command.

use mavlink::dialects::ardupilotmega::{MavCmd, MavMessage, MISSION_ITEM_INT_DATA};
use mavlink::{MAVLinkMessageRaw, MAVLinkV2MessageRaw, MavHeader, MessageData};
use num_traits::FromPrimitive;

/// Where `command` is in the MISSION_ITEM_INT payload.
const COMMAND_AT: usize = 30;
/// MISSION_ITEM_INT with its extension field.
const PAYLOAD: usize = 38;

/// MAVLink 2 incompatibility flag: the frame has a signature.
const IFLAG_SIGNED: u8 = 1;

const STAND_INS: [MavCmd; 4] = [
    MavCmd::MAV_CMD_USER_1,
    MavCmd::MAV_CMD_USER_2,
    MavCmd::MAV_CMD_USER_3,
    MavCmd::MAV_CMD_USER_4,
];

/// The item's command, also when the library doesn't know it.
pub fn command_of(it: &MISSION_ITEM_INT_DATA) -> u16 {
    let low = u16::from(it.current >> 1) | u16::from(it.autocontinue >> 1) << 7;
    match STAND_INS.iter().position(|c| *c == it.command) {
        Some(top) if low != 0 => (top as u16) << 14 | low,
        _ => it.command as u16,
    }
}

/// `current` and `autocontinue` as they are on the wire.
pub fn flags_of(it: &MISSION_ITEM_INT_DATA) -> (u8, u8) {
    if command_of(it) == it.command as u16 {
        (it.current, it.autocontinue)
    } else {
        (it.current & 1, it.autocontinue & 1)
    }
}

/// Give the item this command. False when it can't be carried.
pub fn set_command(it: &mut MISSION_ITEM_INT_DATA, command: u16) -> bool {
    if let Some(known) = MavCmd::from_u16(command) {
        it.command = known;
        return true;
    }
    let low = command & 0x3fff;
    if low == 0 {
        return false;
    }
    it.command = STAND_INS[usize::from(command >> 14)];
    it.current = (it.current & 1) | ((low & 0x7f) as u8) << 1;
    it.autocontinue = (it.autocontinue & 1) | ((low >> 7) as u8) << 1;
    true
}

/// Decode a frame, a mission item with a new command too.
pub fn parse(raw: &MAVLinkMessageRaw) -> Option<MavMessage> {
    let (version, id) = (raw.version(), raw.message_id());
    if let Ok(m) = <MavMessage as mavlink::Message>::parse(version, id, raw.payload()) {
        return Some(m);
    }
    if id != MISSION_ITEM_INT_DATA::ID {
        return None;
    }
    // MAVLink 2 trims trailing zeros.
    let mut p = [0u8; PAYLOAD];
    let n = raw.payload().len().min(PAYLOAD);
    p[..n].copy_from_slice(&raw.payload()[..n]);
    let at = COMMAND_AT..COMMAND_AT + 2;
    let command = u16::from_le_bytes([p[COMMAND_AT], p[COMMAND_AT + 1]]);
    p[at].copy_from_slice(&(MavCmd::MAV_CMD_NAV_WAYPOINT as u16).to_le_bytes());
    let mut it = MISSION_ITEM_INT_DATA::deser(version, &p).ok()?;
    set_command(&mut it, command).then_some(MavMessage::MISSION_ITEM_INT(it))
}

/// The item with its real command, ready to be made into a frame.
#[derive(Clone, Debug, PartialEq)]
struct NewItem {
    payload: [u8; PAYLOAD],
}

impl MessageData for NewItem {
    type Message = MavMessage;
    const ID: u32 = MISSION_ITEM_INT_DATA::ID;
    const NAME: &'static str = MISSION_ITEM_INT_DATA::NAME;
    const EXTRA_CRC: u8 = MISSION_ITEM_INT_DATA::EXTRA_CRC;
    const ENCODED_LEN: usize = PAYLOAD;

    fn ser(&self, _: mavlink::MavlinkVersion, out: &mut [u8]) -> usize {
        out[..PAYLOAD].copy_from_slice(&self.payload);
        // As MAVLink 2 wants it: without trailing zeros.
        self.payload
            .iter()
            .rposition(|b| *b != 0)
            .map_or(1, |i| i + 1)
    }

    fn deser(_: mavlink::MavlinkVersion, p: &[u8]) -> Result<Self, mavlink::error::ParserError> {
        let mut payload = [0u8; PAYLOAD];
        let n = p.len().min(PAYLOAD);
        payload[..n].copy_from_slice(&p[..n]);
        Ok(Self { payload })
    }
}

/// The frame of a mission item with a new command; None for every other
/// message, which the library encodes itself. `signed`: leave room for a
/// signature, which the caller adds.
pub fn frame(header: &MavHeader, msg: &MavMessage, signed: bool) -> Option<MAVLinkV2MessageRaw> {
    let MavMessage::MISSION_ITEM_INT(it) = msg else {
        return None;
    };
    let command = command_of(it);
    if command == it.command as u16 {
        return None;
    }
    let mut it = it.clone();
    (it.current, it.autocontinue) = flags_of(&it);
    let mut item = NewItem {
        payload: [0; PAYLOAD],
    };
    it.ser(mavlink::MavlinkVersion::V2, &mut item.payload);
    item.payload[COMMAND_AT..COMMAND_AT + 2].copy_from_slice(&command.to_le_bytes());
    let mut raw = MAVLinkV2MessageRaw::new();
    if signed {
        *raw.incompatibility_flags_mut() = IFLAG_SIGNED;
    }
    raw.serialize_message_data(*header, &item);
    Some(raw)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mavlink::dialects::ardupilotmega::MavMissionType;

    fn item(command: u16) -> MISSION_ITEM_INT_DATA {
        let mut it = MISSION_ITEM_INT_DATA {
            param1: 120.0,
            param4: f32::NAN,
            seq: 3,
            target_system: 1,
            autocontinue: 1,
            mission_type: MavMissionType::MAV_MISSION_TYPE_FENCE,
            ..Default::default()
        };
        assert!(set_command(&mut it, command));
        it
    }

    #[test]
    fn a_new_command_goes_out_and_comes_back() {
        let header = MavHeader::default();
        for command in [5005, 1, 127, 128, 0x3fff, 0x4001, 0xffff] {
            if MavCmd::from_u16(command).is_some() {
                continue;
            }
            let it = item(command);
            assert_eq!(command_of(&it), command);
            assert_eq!(flags_of(&it), (0, 1));
            let raw = frame(&header, &MavMessage::MISSION_ITEM_INT(it), false).unwrap();
            assert!(raw.has_valid_crc::<MavMessage>());
            let p = raw.payload();
            assert_eq!(u16::from_le_bytes([p[30], p[31]]), command, "on the wire");
            assert_eq!((p[35], p[36]), (0, 1));
            let Some(MavMessage::MISSION_ITEM_INT(back)) = parse(&MAVLinkMessageRaw::V2(raw))
            else {
                panic!("{command} not read");
            };
            assert_eq!(command_of(&back), command);
            assert_eq!((back.param1, back.seq, back.target_system), (120.0, 3, 1));
            assert_eq!(back.mission_type, MavMissionType::MAV_MISSION_TYPE_FENCE);
        }
    }

    #[test]
    fn known_commands_are_left_alone() {
        let it = item(MavCmd::MAV_CMD_USER_2 as u16);
        assert_eq!(command_of(&it), MavCmd::MAV_CMD_USER_2 as u16);
        assert_eq!(flags_of(&it), (0, 1));
        assert!(frame(
            &MavHeader::default(),
            &MavMessage::MISSION_ITEM_INT(it),
            false
        )
        .is_none());
        assert!(!set_command(&mut item(16), 0));
    }
}
