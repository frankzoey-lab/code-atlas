using System.Collections.Generic;

namespace Game.Pins
{
    public interface IHittable
    {
        void Hit(int damage);
    }

    /// <summary>One pin. See <see cref="Rack"/>.</summary>
    /// <remarks>Not shown.</remarks>
    public partial class Pin : IHittable
    {
        public Shield Shield { get; private set; } = new();

        public void Hit(int damage)
        {
            Shield?.Absorb(damage);
            Log("hit");
        }

        public void Hit(int damage, bool hard) => Hit(damage);

        class Marker
        {
            void Draw() => Log("marker");
        }
    }

    public class Shield
    {
        public void Absorb(int damage) { }
        public string Label() => "";
    }

    public static class PinExtensions
    {
        public static bool IsStanding(this Pin pin) => true;
    }
}
