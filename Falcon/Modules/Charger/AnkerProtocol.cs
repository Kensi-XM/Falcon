// The Anker Prime BLE protocol, ported from SolixBLE (https://github.com/flip-dots/SolixBLE,
// MIT License, Copyright (c) Harvey Lelliott and contributors): framing, parameters, the
// encrypted negotiation (static AES-GCM -> ECDH P-256 -> session AES-GCM) and the client-token
// registration. Only the ECDH path is ported (the one the Prime Charger 250W uses).
using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;

namespace Falcon.Modules.Charger;

/// <summary>One frame: ff 09 | length u16 LE | 03 composer channel | command u16 BE | payload | xor.</summary>
public sealed record AnkerFrame(byte Composer, byte Channel, bool Fragmented, bool Encrypted, bool Response, int Message, byte[] Payload)
{
    public const byte ChannelNegotiation = 0x01;
    public const byte ChannelSession = 0x0F;
    public const byte ChannelApp = 0x11;

    /// <summary>Message type with the response bit (0x800), as SolixBLE compares them.</summary>
    public int MsgType => Message | (Response ? 0x800 : 0);

    public static byte[] Build(byte channel, ushort command, ReadOnlySpan<byte> payload)
    {
        var frame = new byte[10 + payload.Length];
        frame[0] = 0xff;
        frame[1] = 0x09;
        BinaryPrimitives.WriteUInt16LittleEndian(frame.AsSpan(2), (ushort)frame.Length);
        frame[4] = 0x03;  // family
        frame[5] = 0x00;  // composer: requests carry 00
        frame[6] = channel;
        BinaryPrimitives.WriteUInt16BigEndian(frame.AsSpan(7), command);
        payload.CopyTo(frame.AsSpan(9));
        byte x = 0;
        for (var i = 0; i < frame.Length - 1; i++) x ^= frame[i];
        frame[^1] = x;
        return frame;
    }

    public static AnkerFrame? Parse(ReadOnlySpan<byte> data)
    {
        if (data.Length < 10 || data[0] != 0xff || data[1] != 0x09) return null;
        int length = BinaryPrimitives.ReadUInt16LittleEndian(data[2..]);
        if (length != data.Length) return null;
        byte x = 0;
        for (var i = 0; i < data.Length - 1; i++) x ^= data[i];
        if (x != data[^1]) return null;
        var command = BinaryPrimitives.ReadUInt16BigEndian(data[7..]);
        return new AnkerFrame(data[5], data[6],
            (command & 0x8000) != 0, (command & 0x4000) != 0, (command & 0x0800) != 0,
            command & 0x07ff, data[9..^1].ToArray());
    }
}

/// <summary>A TLV parameter: key | length | [type when length > 1] | value.</summary>
public sealed record AnkerParam(byte Key, byte? Type, byte[] Value)
{
    /// <summary>The type byte followed by the value: what SolixBLE reads integers from.</summary>
    public byte[] Legacy => Type is { } t ? [t, .. Value] : Value;

    public static AnkerParam Raw(byte key, byte[] value) => new(key, null, value);
    public static AnkerParam Typed(byte key, byte type, byte[] value) => new(key, type, value);
}

public static class AnkerParams
{
    public static byte[] Build(IEnumerable<AnkerParam> parameters)
    {
        var bytes = new List<byte>();
        foreach (var p in parameters)
        {
            bytes.Add(p.Key);
            bytes.Add((byte)((p.Type is null ? 0 : 1) + p.Value.Length));
            if (p.Type is { } t) bytes.Add(t);
            bytes.AddRange(p.Value);
        }
        return [.. bytes];
    }

    /// <summary>Replies start with a status byte (below 0xA1); pushes do not.</summary>
    public static (byte? Status, Dictionary<byte, AnkerParam> Values) Parse(ReadOnlySpan<byte> payload)
    {
        byte? status = null;
        var i = 0;
        if (payload.Length > 0 && payload[0] < 0xA1) status = payload[i++];
        var values = new Dictionary<byte, AnkerParam>();
        while (i + 2 <= payload.Length)
        {
            var key = payload[i];
            int length = payload[i + 1];
            i += 2;
            if (i + length > payload.Length) break;
            byte? type = null;
            var valueStart = i;
            if (length > 1) { type = payload[i]; valueStart++; }
            values[key] = new AnkerParam(key, type, payload[valueStart..(i + length)].ToArray());
            i += length;
        }
        return (status, values);
    }

    public static byte[] Timestamp() =>
        BitConverter.GetBytes((uint)DateTimeOffset.UtcNow.ToUnixTimeSeconds()); // little endian on every .NET target
}

/// <summary>AES-GCM keys: 16-byte key, 16-byte IV whose first 12 bytes are the (fixed) nonce.</summary>
public sealed class AnkerKeys(byte[] key, byte[] iv)
{
    private static readonly byte[] Aad = Convert.FromHexString("3322110077665544bbaa9988ffeeddcc");

    /// <summary>The static negotiation key every Prime device starts with.</summary>
    public static readonly AnkerKeys Static = new(
        Convert.FromHexString("b8ff7422955d4eb6d554a2c470280559"),
        Convert.FromHexString("6ba3e3f2f3a60f2971ce5d1fd821cfa3"));

    /// <summary>From the 32-byte ECDH secret: key = first half, IV = second half.</summary>
    public static AnkerKeys FromSecret(byte[] secret) => new(secret[..16], secret[16..32]);

    private ReadOnlySpan<byte> Nonce => iv.AsSpan(0, 12);

    public byte[] Encrypt(ReadOnlySpan<byte> plain)
    {
        using var gcm = new AesGcm(key, 16);
        var output = new byte[plain.Length + 16];
        gcm.Encrypt(Nonce, plain, output.AsSpan(0, plain.Length), output.AsSpan(plain.Length), Aad);
        return output;
    }

    public byte[] Decrypt(ReadOnlySpan<byte> sealedData)
    {
        if (sealedData.Length < 16) throw new CryptographicException("payload shorter than the GCM tag");
        using var gcm = new AesGcm(key, 16);
        var plain = new byte[sealedData.Length - 16];
        gcm.Decrypt(Nonce, sealedData[..^16], sealedData[^16..], plain, Aad);
        return plain;
    }
}

/// <summary>Per-port reading: status 0 = nothing connected, 1 = output, 2 = input.</summary>
public sealed record AnkerPort(string Name, int Status, double Volts, double Amps, double Watts);

/// <summary>
/// The switch and the shutdown timer of C1-C4 or of the USB-A pair ("A"). Unlike the live
/// status, On says whether the port is switched on, also with nothing plugged in.
/// </summary>
public sealed record AnkerSwitch(string Port, bool On, bool TimerOn, int TimerSeconds, int TimerRemaining,
    AnkerTime TurnOn, AnkerTime TurnOff, bool Priority);

/// <summary>
/// One half of a port's daily schedule, by the charger's clock (it gets Falcon's time zone).
/// Minute of the day; Days: bit 0 = Monday ... bit 6 = Sunday, 0 = only once.
/// </summary>
public sealed record AnkerTime(bool On, int Minute, int Days);

/// <summary>When the screen shows the clock; outside these hours it goes dark. Minutes of the day.</summary>
public sealed record AnkerHours(int From, int To, int Days);

/// <summary>
/// Settings of the charger as a whole; null = this firmware does not tell. Mode: 1 AI power,
/// 2 priority ports, 3 two laptops first, 4 low current, 5 own limits (set in the Anker app).
/// Timeout: 0 never, 1 = 30 s, 2 = 1 min, 3 = 5 min, 4 = 30 min. Clock: 0 off, 1-3 the built-in
/// themes, more = a theme from the app. Updating: a firmware update is running, percent.
/// </summary>
public sealed record AnkerOptions(int? Mode, int? Brightness, int? Timeout, int? Clock, int? Clock24, int? Knob,
    int? Compatibility, int? Identify, AnkerHours? Hours, int? Updating);

/// <summary>
/// What a USB-C device says about itself (USB Power Delivery: vendor and product number) and what
/// the charger makes of it (class and model, 0xffff = not recognised).
/// </summary>
public sealed record AnkerDevice(int Vendor, int Product, int Class = 0xffff, int Model = 0xffff);

/// <summary>The charger's settings as it reports them on request (message 4200).</summary>
public sealed record AnkerSettings(IReadOnlyList<AnkerSwitch> Switches, int Faults, string? Firmware, AnkerOptions Options);

/// <summary>
/// The negotiation as a state machine: <see cref="Start"/> gives the first frame, every frame the
/// device sends goes to <see cref="OnFrame"/>, which returns the frames to write back.
/// Events tell the service when the client is authorized, needs a press on the charger, or
/// telemetry arrived.
/// </summary>
public sealed class AnkerSession(string clientToken, string region, ILogger logger)
{
    private const int Connect = 0x001, NegotiateCapability = 0x003, SetCapability = 0x005,
        GetPublicKey = 0x021, GetAesKey = 0x022, GetAuthentication = 0x027, GetDeviceInfo = 0x029;
    private const byte ClientEncrypt = 0x20;
    private const byte EcdhEncrypted = 0x44;
    private static readonly string[] PortNames = ["C1", "C2", "C3", "C4", "A1", "A2"];

    /// <summary>What can be switched; the place in the list is the number in the commands.</summary>
    public static readonly IReadOnlyList<string> Switchable = ["C1", "C2", "C3", "C4", "A"];

    /// <summary>The settings that are one number: command and allowed values (meaning: <see cref="AnkerOptions"/>).</summary>
    public static readonly IReadOnlyDictionary<string, (ushort Command, int Min, int Max)> Settable =
        new Dictionary<string, (ushort, int, int)>
        {
            ["timeout"] = (0x4203, 0, 4),
            ["brightness"] = (0x4204, 0, 100),
            ["clock"] = (0x4205, 0, 3),
            ["mode"] = (0x4206, 1, 4),
            ["knob"] = (0x420e, 0, 1),
            ["clock24"] = (0x4210, 0, 1),
            ["compatibility"] = (0x4214, 0, 1),
            ["identify"] = (0x4223, 0, 1),
        };

    private int _theme; // the clock theme last reported: switching the clock off must keep it
    private AnkerKeys? _sessionKeys;
    private ECDiffieHellman? _ecdh;
    private ushort? _mtu;
    private byte? _authMethod;
    private readonly Dictionary<(byte, int), List<byte[]>> _fragments = [];

    public bool Authorized { get; private set; }
    public string? Serial { get; private set; }

    /// <summary>The charger waits this many seconds for a press on its knob (new client token).</summary>
    public event Action<int>? ConfirmationRequired;
    public event Action? AuthorizedNow;
    public event Action<IReadOnlyList<AnkerPort>>? Telemetry;
    public event Action<AnkerSettings>? Settings;

    /// <summary>The devices on C1-C4; null = nothing there, or it does not say.</summary>
    public event Action<IReadOnlyList<AnkerDevice?>>? Devices;

    public byte[] Start() => Negotiation(Connect, [AnkerParam.Raw(0xa1, AnkerParams.Timestamp())]);

    /// <summary>The keep-alive / subscription the charger needs every 10 s to keep streaming.</summary>
    public byte[] KeepAlive() => SessionCommand(0x420b, [AnkerParam.Raw(0xa1, [0x21])]);

    /// <summary>
    /// Asks for the settings (the answer raises <see cref="Settings"/>). The live readings pause
    /// until the next <see cref="KeepAlive"/>: send it some 0.4 s later.
    /// </summary>
    public byte[] RequestSettings() => SessionCommand(0x4200, [AnkerParam.Raw(0xa1, [0x21])]);

    /// <summary>
    /// Switches a port on or off (command 4207). Ports as in <see cref="Switchable"/>: "A" is A1
    /// and A2 together (the charger switches the USB-A pair as one).
    /// </summary>
    public byte[] SetPort(string port, bool on) => SessionCommand(0x4207, [
        AnkerParam.Raw(0xa1, [0x21]),
        AnkerParam.Typed(0xa2, 1, [Number(port)]),
        AnkerParam.Typed(0xa3, 1, [(byte)(on ? 1 : 0)]),
    ]);

    /// <summary>Switches a port off after this many seconds (command 4209); 0 = cancel the timer.</summary>
    public byte[] SetTimer(string port, int seconds)
    {
        var timer = new byte[5]; // on / off, then the seconds
        timer[0] = (byte)(seconds > 0 ? 1 : 0);
        BinaryPrimitives.WriteInt32LittleEndian(timer.AsSpan(1), seconds);
        return SessionCommand(0x4209, [
            AnkerParam.Raw(0xa1, [0x21]),
            AnkerParam.Typed(0xa2, 1, [Number(port)]),
            AnkerParam.Typed(0xa3, 4, timer),
        ]);
    }

    /// <summary>Half of a port's daily schedule (command 4208): when it goes on, or when it goes off.</summary>
    public byte[] SetSchedule(string port, bool turnOn, AnkerTime time) => SessionCommand(0x4208, [
        AnkerParam.Raw(0xa1, [0x21]),
        AnkerParam.Typed(0xa2, 1, [Number(port)]),
        AnkerParam.Typed(0xa3, 1, [(byte)(turnOn ? 1 : 0)]),
        AnkerParam.Typed(0xa4, 3, [(byte)(time.On ? 1 : 0), (byte)(time.Minute / 60), (byte)(time.Minute % 60), (byte)time.Days]),
    ]);

    /// <summary>
    /// The USB-C ports served first, two at most (command 420c). It also switches the charger to
    /// the priority mode. As with every change of mode all ports lose power for about 8 seconds.
    /// </summary>
    public byte[] SetPriority(IReadOnlyList<string> ports) => Setting(0x420c, (byte)ports.Aggregate(0, (mask, p) => mask | 1 << Number(p)));

    /// <summary>One of <see cref="Settable"/>.</summary>
    public byte[] SetOption(string name, int value)
    {
        var (command, min, max) = Settable[name];
        if (value < min || value > max) throw new ArgumentOutOfRangeException(nameof(value));
        // The clock: bit 7 = shown, below it the theme, counted from 0.
        if (name == "clock") value = value == 0 ? _theme : 0x80 | value - 1;
        return Setting(command, (byte)value);
    }

    /// <summary>When the screen shows the clock (command 4213).</summary>
    public byte[] SetScreenHours(AnkerHours hours) => SessionCommand(0x4213, [
        AnkerParam.Raw(0xa1, [0x21]),
        AnkerParam.Typed(0xa2, 4, [(byte)(hours.From / 60), (byte)(hours.From % 60), (byte)(hours.To / 60), (byte)(hours.To % 60), (byte)hours.Days]),
    ]);

    private byte[] Setting(ushort command, byte value) =>
        SessionCommand(command, [AnkerParam.Raw(0xa1, [0x21]), AnkerParam.Typed(0xa2, 1, [value])]);

    private static byte Number(string port)
    {
        for (var i = 0; i < Switchable.Count; i++) if (Switchable[i] == port) return (byte)i;
        throw new ArgumentException($"unknown port {port}");
    }

    public List<byte[]> OnFrame(AnkerFrame frame)
    {
        var payload = frame.Payload;
        if (frame.Fragmented)
        {
            var whole = Reassemble(frame);
            if (whole is null) return [];
            payload = whole;
        }

        if (frame.Channel == AnkerFrame.ChannelNegotiation ||
            (frame.Channel is AnkerFrame.ChannelSession or AnkerFrame.ChannelApp && frame.Response &&
             frame.Message is GetAesKey or GetAuthentication && !Authorized))
            return OnNegotiation(frame, payload);

        if (frame.Channel is not (AnkerFrame.ChannelSession or AnkerFrame.ChannelApp)) return [];
        var plain = frame.Encrypted ? Decrypt(payload) : payload;
        if (plain is null) return [];

        if (frame.MsgType is 0x300 or 0x303 or 0xA00)
        {
            if (frame.Encrypted && !Authorized) return MarkAuthorized(); // a push we could read proves it
            if (frame.MsgType == 0xA00) OnSettings(plain);
            else if (frame.MsgType == 0x303) OnTelemetry(plain);
            // 0x300 = statistics for Anker's cloud, laid out differently (SolixBLE, prime_device.py)
        }
        return [];
    }

    private List<byte[]> OnNegotiation(AnkerFrame frame, byte[] payload)
    {
        if (!frame.Response) return []; // only replies (and the grant, which is one too)
        var plain = frame.Encrypted ? Decrypt(payload) : payload;
        if (plain is null) return [];
        var (status, p) = AnkerParams.Parse(plain);

        switch (frame.Message)
        {
            case Connect:
                return [Negotiation(NegotiateCapability, [
                    AnkerParam.Raw(0xa1, AnkerParams.Timestamp()),
                    AnkerParam.Raw(0xa3, [ClientEncrypt]),
                    AnkerParam.Raw(0xa4, [0x00, 0xf0]),
                ])];

            case NegotiateCapability:
                var encryptMethod = p.TryGetValue(0xa3, out var a3) ? a3.Legacy[0] : (byte)0;
                if (p.TryGetValue(0xa2, out var a2) && a2.Legacy.Length >= 2) _mtu = BinaryPrimitives.ReadUInt16LittleEndian(a2.Legacy);
                if (p.TryGetValue(0xa5, out var a5)) _authMethod = a5.Legacy[0];
                if ((encryptMethod & EcdhEncrypted) == 0 || _authMethod is null)
                    throw new NotSupportedException($"charger offers no ECDH (encrypt {encryptMethod:x2}, auth {_authMethod?.ToString("x2") ?? "none"}) - older firmware is not supported yet");
                return [Negotiation(GetDeviceInfo, [AnkerParam.Raw(0xa1, AnkerParams.Timestamp())])];

            case GetDeviceInfo:
                if (p.TryGetValue(0xa4, out var serial)) Serial = Encoding.ASCII.GetString(serial.Legacy).TrimEnd('\0');
                var mtu = new byte[2];
                BinaryPrimitives.WriteUInt16LittleEndian(mtu, _mtu ?? 0xF000);
                return [Negotiation(SetCapability, [
                    AnkerParam.Raw(0xa1, AnkerParams.Timestamp()),
                    AnkerParam.Raw(0xa3, [ClientEncrypt]),
                    AnkerParam.Raw(0xa4, mtu),
                    AnkerParam.Raw(0xa5, [EcdhEncrypted]),
                    AnkerParam.Raw(0xa6, [_authMethod!.Value]),
                ])];

            case SetCapability:
                if (status is not 0) throw new InvalidOperationException($"SET_CAPABILITY refused ({status:x2})");
                _ecdh = ECDiffieHellman.Create(ECCurve.NamedCurves.nistP256);
                var q = _ecdh.ExportParameters(false).Q;
                return [Negotiation(GetPublicKey, [AnkerParam.Raw(0xa1, [.. q.X!, .. q.Y!])])];

            case GetPublicKey:
                if (_ecdh is null || !p.TryGetValue(0xa1, out var device) || device.Legacy.Length != 64)
                    throw new InvalidOperationException("GET_PUBLIC_KEY reply without the device key");
                using (var peer = ECDiffieHellman.Create(new ECParameters
                {
                    Curve = ECCurve.NamedCurves.nistP256,
                    Q = new ECPoint { X = device.Legacy[..32], Y = device.Legacy[32..] },
                }))
                {
                    _sessionKeys = AnkerKeys.FromSecret(_ecdh.DeriveRawSecretAgreement(peer.PublicKey));
                }
                return [Negotiation(GetAesKey, [
                    AnkerParam.Raw(0xa1, AnkerParams.Timestamp()),
                    AnkerParam.Raw(0xa3, BitConverter.GetBytes(SecondsWestOfUtc())),
                    AnkerParam.Raw(0xa5, Encoding.ASCII.GetBytes(PosixTimeZone())),
                ])];

            case GetAesKey:
                return Authorized ? [] : [Negotiation(GetAuthentication, [
                    AnkerParam.Raw(0xa1, AnkerParams.Timestamp()),
                    AnkerParam.Raw(0xa2, Encoding.ASCII.GetBytes(clientToken)),
                ])];

            case GetAuthentication:
                if (status == 0x00) return MarkAuthorized();
                if (status == 0x09)
                {
                    var window = p.TryGetValue(0xa1, out var w) && w.Legacy.Length >= 2 ? BinaryPrimitives.ReadUInt16LittleEndian(w.Legacy) : 30;
                    ConfirmationRequired?.Invoke(window);
                    return [];
                }
                logger.LogInformation("CHARGER: registration status {Status:x2}, not authorized", status);
                return [];
        }
        return [];
    }

    private List<byte[]> MarkAuthorized()
    {
        if (Authorized) return [];
        Authorized = true;
        AuthorizedNow?.Invoke();
        // What the app sends once authorized: subscribe, and tell it the region and our token.
        return [
            RequestSettings(),
            SessionCommand(0x420a, [
                AnkerParam.Raw(0xa1, [0x21]),
                AnkerParam.Typed(0xa2, 2, Encoding.ASCII.GetBytes(region)),
                AnkerParam.Typed(0xa3, 4, Encoding.ASCII.GetBytes(clientToken)),
            ]),
            KeepAlive(),
        ];
    }

    private void OnTelemetry(byte[] plain)
    {
        var (_, p) = AnkerParams.Parse(plain);
        var ports = new List<AnkerPort>();
        for (var i = 0; i < PortNames.Length; i++)
        {
            if (!p.TryGetValue((byte)(0xa2 + i), out var port) || port.Legacy.Length < 8) return;
            var v = port.Legacy;
            int status = v[1];
            if (status > 2) return; // not the layout we know: no values rather than wrong ones
            ports.Add(new AnkerPort(PortNames[i], status,
                BinaryPrimitives.ReadUInt16LittleEndian(v.AsSpan(2)) / 1000.0,
                BinaryPrimitives.ReadUInt16LittleEndian(v.AsSpan(4)) / 1000.0,
                BinaryPrimitives.ReadUInt16LittleEndian(v.AsSpan(6)) / 100.0));
        }
        Telemetry?.Invoke(ports);
        OnDevices(p, 0xa8, 0xa9);
    }

    // The settings: aa-ad = C1-C4, ae = the USB-A pair, 19 bytes each: switch | schedule on (4) |
    // schedule off (4) | timer on, seconds, remaining (1 + 4 + 4) | priority. a2 = firmware,
    // a3 = faults, af-b9, bb, bf = the charger as a whole, bd, be = devices.
    private void OnSettings(byte[] plain)
    {
        var (_, p) = AnkerParams.Parse(plain);
        var switches = new List<AnkerSwitch>();
        for (var i = 0; i < Switchable.Count; i++)
        {
            if (!p.TryGetValue((byte)(0xaa + i), out var port) || port.Value.Length < 18) continue;
            var v = port.Value;
            if (v[0] > 1 || v[9] > 1) continue; // not the layout we know
            switches.Add(new AnkerSwitch(Switchable[i], v[0] == 1, v[9] == 1,
                (int)Math.Min(int.MaxValue, BinaryPrimitives.ReadUInt32LittleEndian(v.AsSpan(10))),
                (int)Math.Min(int.MaxValue, BinaryPrimitives.ReadUInt32LittleEndian(v.AsSpan(14))),
                Time(v, 1), Time(v, 5), v.Length > 18 && v[18] == 2));
        }
        if (switches.Count == 0) return;

        int Word(byte key) => p.TryGetValue(key, out var x) && x.Value.Length >= 2 ? BinaryPrimitives.ReadUInt16LittleEndian(x.Value) : 0;
        var version = Word(0xa2); // 2116 = 2.1.1.6
        Settings?.Invoke(new AnkerSettings(switches, Word(0xa3), version > 0 ? string.Join('.', version.ToString().ToCharArray()) : null, Options(p)));
        OnDevices(p, 0xbd, 0xbe);
    }

    // On (ff = never set), hour, minute, days.
    private static AnkerTime Time(byte[] v, int at) => new(v[at] == 1, Math.Min(v[at + 1] * 60 + v[at + 2], 1439), v[at + 3] & 0x7f);

    private AnkerOptions Options(Dictionary<byte, AnkerParam> p)
    {
        int? Number(byte key) => p.TryGetValue(key, out var x) && x.Value.Length >= 1 ? x.Value[0] : null;
        byte[]? Bytes(byte key, int length) => p.TryGetValue(key, out var x) && x.Value.Length >= length ? x.Value : null;
        var clock = Number(0xaf);
        if (clock is { } c) _theme = c & 0x3f;
        return new AnkerOptions(
            Mode: Number(0xb1),
            Brightness: Number(0xb3),
            Timeout: Number(0xb0),
            Clock: clock is null ? null : (clock & 0x80) != 0 ? _theme + 1 : 0,
            Clock24: Number(0xb5),
            Knob: Number(0xb4),
            Compatibility: Number(0xbb),
            Identify: Number(0xbf),
            Hours: Bytes(0xb9, 5) is { } h ? new AnkerHours(Math.Min(h[0] * 60 + h[1], 1439), Math.Min(h[2] * 60 + h[3], 1439), h[4] & 0x7f) : null,
            Updating: Bytes(0xb2, 2) is [not 0, var percent, ..] ? percent : null);
    }

    // Vendor and product of the devices on C1-C4. fffa, ffff and 0 stand for "none".
    // The second list is the charger's own answer to them: class and model.
    private void OnDevices(Dictionary<byte, AnkerParam> p, byte key, byte knownKey)
    {
        if (!p.TryGetValue(key, out var list) || list.Value.Length < 16) return;
        var known = p.TryGetValue(knownKey, out var k) && k.Value.Length >= 16 ? k.Value : null;
        int Known(int at) => known is null ? 0xffff : BinaryPrimitives.ReadUInt16LittleEndian(known.AsSpan(at));
        Devices?.Invoke(Enumerable.Range(0, 4).Select(i =>
        {
            var vendor = BinaryPrimitives.ReadUInt16LittleEndian(list.Value.AsSpan(i * 4));
            return vendor is 0 or 0xfffa or 0xffff ? null
                : new AnkerDevice(vendor, BinaryPrimitives.ReadUInt16LittleEndian(list.Value.AsSpan(i * 4 + 2)), Known(i * 4), Known(i * 4 + 2));
        }).ToList());
    }

    private byte[] Negotiation(int message, List<AnkerParam> parameters)
    {
        var payload = AnkerParams.Build(parameters);
        return AnkerFrame.Build(AnkerFrame.ChannelNegotiation, (ushort)(0x4000 | message), (_sessionKeys ?? AnkerKeys.Static).Encrypt(payload));
    }

    private byte[] SessionCommand(ushort command, List<AnkerParam> parameters)
    {
        parameters.Add(AnkerParam.Typed(0xfe, 3, AnkerParams.Timestamp()));
        var payload = AnkerParams.Build(parameters);
        return AnkerFrame.Build(AnkerFrame.ChannelSession, command, (_sessionKeys ?? AnkerKeys.Static).Encrypt(payload));
    }

    private byte[]? Decrypt(byte[] payload)
    {
        try { return (_sessionKeys ?? AnkerKeys.Static).Decrypt(payload); }
        catch (CryptographicException ex)
        {
            logger.LogDebug("CHARGER: could not decrypt a frame: {Message}", ex.Message);
            return null;
        }
    }

    // Fragments: first payload byte = index << 4 | total, 1-based and in order.
    private byte[]? Reassemble(AnkerFrame frame)
    {
        if (frame.Payload.Length < 1) return null;
        var index = frame.Payload[0] >> 4;
        var total = frame.Payload[0] & 0x0f;
        var key = (frame.Channel, frame.MsgType);
        if (!_fragments.TryGetValue(key, out var parts)) _fragments[key] = parts = [];
        parts.Add(frame.Payload[1..]);
        if (index != parts.Count) { parts.Clear(); return null; }
        if (total != parts.Count) return null;
        var whole = parts.SelectMany(x => x).ToArray();
        parts.Clear();
        return whole;
    }

    private static int SecondsWestOfUtc() => -(int)TimeZoneInfo.Local.GetUtcOffset(DateTime.UtcNow).TotalSeconds;

    /// <summary>The POSIX TZ string: the last line of the zone's tzdata file ("CET-1CEST,M3.5.0,M10.5.0/3").</summary>
    private static string PosixTimeZone()
    {
        try
        {
            var file = File.Exists("/etc/localtime") ? "/etc/localtime" : Path.Combine("/usr/share/zoneinfo", TimeZoneInfo.Local.Id);
            var lines = File.ReadAllLines(file, Encoding.ASCII);
            var last = lines.LastOrDefault(l => l.Length > 0)?.Trim();
            if (!string.IsNullOrEmpty(last) && last.All(c => c is >= ' ' and <= '~')) return last;
        }
        catch (Exception) { /* not on Linux, or no tzdata */ }
        return "UTC0";
    }
}
