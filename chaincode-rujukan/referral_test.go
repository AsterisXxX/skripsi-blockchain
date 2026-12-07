package main

import (
	"encoding/json"
	"errors"
	"testing"

	"github.com/hyperledger/fabric-chaincode-go/pkg/cid"
	"github.com/hyperledger/fabric-chaincode-go/shim"
	"github.com/hyperledger/fabric-contract-api-go/contractapi"
)

type fakeIdentity struct {
	cid.ClientIdentity
	msp string
	err error
}

func (i *fakeIdentity) GetMSPID() (string, error) {
	return i.msp, i.err
}

type fakeStub struct {
	shim.ChaincodeStubInterface
	data  []byte
	reads int
}

func (s *fakeStub) GetState(_ string) ([]byte, error) {
	s.reads++
	return s.data, nil
}

type fakeContext struct {
	contractapi.TransactionContextInterface
	identity *fakeIdentity
	stub     *fakeStub
}

func (c *fakeContext) GetClientIdentity() cid.ClientIdentity {
	return c.identity
}
func (c *fakeContext) GetStub() shim.ChaincodeStubInterface {
	return c.stub
}

func TestGetReferralAuthorization(t *testing.T) {
	cases := []struct {
		name, msp, id, sender, receiver string
		identityError, allowed          bool
		reads                           int
	}{
		{"sender", "Org1MSP", "REF1", "Org1MSP", "Org2MSP", false, true, 1},
		{"receiver", "Org2MSP", "REF1", "Org1MSP", "Org2MSP", false, true, 1},
		{"foreign", "OtherMSP", "REF1", "Org1MSP", "Org2MSP", false, false, 0},
		{"empty MSP", "", "REF1", "Org1MSP", "Org2MSP", false, false, 0},
		{"identity error", "", "REF1", "Org1MSP", "Org2MSP", true, false, 0},
		{"empty ID", "Org1MSP", "", "Org1MSP", "Org2MSP", false, false, 0},
		{"unrelated", "Org1MSP", "REF1", "Org3MSP", "Org4MSP", false, false, 1},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			data, err := json.Marshal(ReferralRecord{
				ReferralID:         "REF1",
				SenderHospitalID:   tc.sender,
				ReceiverHospitalID: tc.receiver,
			})
			if err != nil {
				t.Fatal(err)
			}

			stub := &fakeStub{data: data}
			identity := &fakeIdentity{msp: tc.msp}
			if tc.identityError {
				identity.err = errors.New("identity unavailable")
			}

			ctx := &fakeContext{identity: identity, stub: stub}
			result, err := new(SmartContract).GetReferral(ctx, tc.id)

			if (err == nil) != tc.allowed {
				t.Fatalf("allowed=%v error=%v", tc.allowed, err)
			}
			if tc.allowed && (result == nil || result.ReferralID != "REF1") {
				t.Fatal("authorized read returned wrong record")
			}
			if !tc.allowed && result != nil {
				t.Fatal("denied read exposed metadata")
			}
			if stub.reads != tc.reads {
				t.Fatalf("reads=%d want=%d", stub.reads, tc.reads)
			}
		})
	}
}

type failingStub struct {
	shim.ChaincodeStubInterface
}

func (s *failingStub) GetState(_ string) ([]byte, error) {
	return nil, errors.New("simulated world state failure")
}

type failingContext struct {
	contractapi.TransactionContextInterface
	identity *fakeIdentity
	stub     *failingStub
}

func (c *failingContext) GetClientIdentity() cid.ClientIdentity {
	return c.identity
}

func (c *failingContext) GetStub() shim.ChaincodeStubInterface {
	return c.stub
}

func TestGetReferralMissingRecord(t *testing.T) {
	ctx := &fakeContext{
		identity: &fakeIdentity{msp: "Org1MSP"},
		stub:     &fakeStub{data: nil},
	}
	record, err := new(SmartContract).GetReferral(ctx, "MISSING")
	if err == nil || record != nil {
		t.Fatal("missing record must fail closed")
	}
}

func TestGetReferralInvalidJSON(t *testing.T) {
	ctx := &fakeContext{
		identity: &fakeIdentity{msp: "Org1MSP"},
		stub:     &fakeStub{data: []byte("{invalid")},
	}
	record, err := new(SmartContract).GetReferral(ctx, "INVALID")
	if err == nil || record != nil {
		t.Fatal("invalid JSON must fail closed")
	}
}

func TestGetReferralWorldStateFailure(t *testing.T) {
	ctx := &failingContext{
		identity: &fakeIdentity{msp: "Org1MSP"},
		stub:     &failingStub{},
	}
	record, err := new(SmartContract).GetReferral(ctx, "REF001")
	if err == nil || record != nil {
		t.Fatal("world state failure must fail closed")
	}
}
