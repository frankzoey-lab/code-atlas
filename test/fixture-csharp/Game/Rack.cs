using System;
using System.Collections.Generic;
using Game.Pins;
using UnityEngine;

namespace Game
{
    public class Rack : MonoBehaviour
    {
        readonly List<Pin> pins = new List<Pin>();
        IHittable target;
        event Action Cleared;

        void Awake()
        {
            var shield = GetComponent<Shield>();
            shield.Absorb(1);
            Cleared += OnCleared;
        }

        void Strike()
        {
            foreach (var pin in pins) pin.Hit(1, true);
            if (pins[0].IsStanding()) target.Hit(1);
            GUI.Label("text");
            pins.Add(new Pin());
        }

        void OnCleared() { }
    }
}
