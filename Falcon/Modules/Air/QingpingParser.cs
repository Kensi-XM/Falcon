using System.Buffers.Binary;

namespace Falcon.Modules.Air;

/// <summary>Values found in one sensor packet. Missing values are null.</summary>
public record AirValues(
    int? Co2 = null,
    double? Pm25 = null,
    double? Pm10 = null,
    double? Temperature = null,
    double? Humidity = null,
    int? Battery = null);

/// <summary>
/// Decodes the BLE advertisement of Qingping sensors (service data of UUID 0xFDCD).
///
/// Layout: [flags][product id][6 bytes MAC, reversed] then records [type][length][value...]:
///   0x01 (4 bytes) temperature int16 /10 °C, humidity uint16 /10 %
///   0x02 (1 byte)  battery %
///   0x12 (4 bytes) PM2.5 uint16, PM10 uint16 (µg/m³)
///   0x13 (2 bytes) CO2 uint16 (ppm)
/// All numbers are little-endian. Example from the Air Monitor Lite:
///   88 24 | 76 8E 31 D1 B5 CC | 01 04 CA 00 BF 01 | 12 04 00 00 00 00 | 13 02 86 02
///   -> 20.2 °C, 44.7 %, PM2.5 0, PM10 0, CO2 646
/// </summary>
public static class QingpingParser
{
    public const string ServiceUuid = "0000fdcd-0000-1000-8000-00805f9b34fb";

    public static AirValues? Parse(ReadOnlySpan<byte> data)
    {
        int? co2 = null, battery = null;
        double? pm25 = null, pm10 = null, temp = null, hum = null;
        var found = false;

        var i = 8; // skip flags, product id and MAC
        while (i + 2 <= data.Length)
        {
            int type = data[i], size = data[i + 1];
            if (i + 2 + size > data.Length) break;
            var value = data.Slice(i + 2, size);

            switch (type)
            {
                case 0x01 when size == 4:
                    temp = BinaryPrimitives.ReadInt16LittleEndian(value) / 10.0;
                    hum = BinaryPrimitives.ReadUInt16LittleEndian(value[2..]) / 10.0;
                    found = true;
                    break;
                case 0x02 when size == 1:
                    battery = value[0];
                    found = true;
                    break;
                case 0x12 when size == 4:
                    pm25 = BinaryPrimitives.ReadUInt16LittleEndian(value);
                    pm10 = BinaryPrimitives.ReadUInt16LittleEndian(value[2..]);
                    found = true;
                    break;
                case 0x13 when size == 2:
                    co2 = BinaryPrimitives.ReadUInt16LittleEndian(value);
                    found = true;
                    break;
            }
            i += 2 + size;
        }

        return found ? new AirValues(co2, pm25, pm10, temp, hum, battery) : null;
    }
}
